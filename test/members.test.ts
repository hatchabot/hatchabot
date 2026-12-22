import { provisionRunning } from './helpers/provisionRunning.js';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import Database from 'better-sqlite3';
import { admitMember, AdmitError, announceToMembers, denyPairing, revokeMember, RevokeError, waitingInvitees } from '../src/orchestrator/members/members.js';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { MockProvider } from '../src/providers/mockProvider.js';
import { Store } from '../src/store/store.js';
import { DISCORD_ID } from './support/fixtures.js';
import { box } from './helpers/routesBox.js';
import { putPath, readerHome, readerOptions } from './helpers/scriptEnv.js';
import { makeWorld, seedRunningAgent, as } from './support/world.js';

/**
 * An emitted script run with `dir` as its cwd, and the volume's folder named
 * by a bare name in it (`.`, or `to`): the folder's own name, which may hold a
 * space, `$HOME`, `$(…)` or `$$`, is never in the shell's source, and the shell
 * has a built environment, not the runner's (HB-1771).
 */
function runInFolder(script: string, dir: string, from = '/home/node/.openclaw', to = '.'): string {
  const o = readerOptions(dir);
  return execFileSync('sh', ['-c', putPath(script, from, to)], { ...o, env: { ...o.env, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` } });
}

async function setup(sharedMemory = true, db = new Database(':memory:')) {
  const store = new Store(db);
  const provider = new MockProvider();
  const { runtimeRef } = await provisionRunning(provider, {
    agentId: 'a1',
    slug: 'a1',
    workspace: { files: {}, configPatch: { agentId: 'a1', authMode: 'api-key' } },
    env: {},
  });
  store.insertAgent({
    id: 'a1', ownerId: 'u1', name: 'Fam', slug: 'a1', state: 'RUNNING', runtimeRef,
    aiProfileId: 'p', hostId: 'h', persona: '', sharedMemory,
    createdAt: 'now', updatedAt: 'now',
  });
  store.insertMembership({ id: 'm1', agentId: 'a1', userId: 'u1', role: 'owner', status: 'active' });
  provider.execResponses.set('sh', {
    code: 0,
    stdout: JSON.stringify({
      requests: [{ id: '555', code: 'CODE1', meta: { username: 'gran', firstName: 'Grandma' } }],
    }),
    stderr: '',
  });
  provider.execResponses.set('pairing approve', { code: 0, stdout: 'ok', stderr: '' });
  const opts = {
    agentId: 'a1', runtimeRef, accountId: 'bot', code: 'CODE1',
    agentName: 'Fam', sharedMemory,
  };
  return { store, provider, opts };
}

describe('admitMember', () => {
  it('automatic Telegram owner binding preserves the recovery hold until explicit pairing, including after restart', async () => {
    const dir = readerHome('pair-confirm-');
    const path = join(dir, 'fixture.sqlite');
    let db = new Database(path);
    onTestFinished(() => { if (db.open) db.close(); rmSync(dir, { recursive: true, force: true }); });
    const { store, provider, opts } = await setup(true, db);
    store.setAccountTelegram('u1', '555');
    store.adoptLocalOwnerData('acct-new', 'u1');
    const automatic = await admitMember({ store, provider }, opts);
    expect(automatic.userId).toBe('acct-new');
    expect(store.getMembership('a1', 'acct-new')?.channelUserId).toBe('555');
    expect(store.adoptionRecovery.forDelivery('acct-new', 'telegram', '555')).toBeUndefined();
    await admitMember({ store, provider }, { ...opts, asSelf: true });
    db.close();
    db = new Database(path);
    const reopened = new Store(db);
    expect(reopened.accountTelegram('acct-new')).toBe('555');
    expect(reopened.adoptionRecovery.forDelivery('acct-new', 'telegram', '555')).toBe('555');
  });

  it('approves the request, creates a bound membership, and sends the disclosure', async () => {
    const { store, provider, opts } = await setup(true);
    const res = await admitMember({ store, provider }, opts);

    expect(res).toMatchObject({ displayName: 'Grandma', channelUserId: '555', alreadyMember: false });
    expect(store.listAllowedChannelUserIds('a1')).toEqual(['555']);
    const member = store.getMembership('a1', res.userId);
    expect(member).toMatchObject({ role: 'user', status: 'active', channelUserId: '555' });

    expect(provider.execLog.some((a) => a.join(' ').startsWith('pairing approve telegram CODE1'))).toBe(true);
    const send = provider.execLog.find((a) => a[0] === 'message' && a[1] === 'send');
    expect(send).toBeDefined();
    expect(send!).toContain('555');
    expect(send![send!.length - 1]).toContain('shared agent');
  });

  it('always says memory is shared: an agent has one memory, whatever it was set to (2026-09-29)', async () => {
    const { store, provider, opts } = await setup(false);
    await admitMember({ store, provider }, opts);
    const send = provider.execLog.find((a) => a[0] === 'message' && a[1] === 'send');
    expect(send![send!.length - 1]).toContain('shared agent');
  });

  describe('"Yes, it\'s <invitee>" (HB-1519)', () => {
    const soon = () => new Date(Date.now() + 30 * 60_000).toISOString();
    const invited = (store: Store, userId = 'u-rosa', expect: string | null = 'rosa_made_up') => {
      store.insertMembership({ id: `m-${userId}`, agentId: 'a1', userId, role: 'user', displayName: 'Aunt Rosa', status: 'active' });
      return store.openPairingWindow('a1', soon(), userId, { ...(expect ? { expect } : {}), kind: 'telegram' });
    };

    it('a knock during an open, named invite may be its person: let in as them, they take that seat, its window closes, and Members has one row', async () => {
      const { store, provider, opts } = await setup();
      const generation = invited(store);
      expect(waitingInvitees(store, 'a1', 'telegram', '555')).toMatchObject([{ userId: 'u-rosa', displayName: 'Aunt Rosa' }]);
      const res = await admitMember({ store, provider }, { ...opts, asMember: 'u-rosa', generation });
      // Was: a second member-<uuid> row for the same person, and "never messaged" at the window's end.
      expect(res).toMatchObject({ userId: 'u-rosa', displayName: 'Aunt Rosa', channelUserId: '555', alreadyMember: false, linkedInvitee: true });
      expect(store.getMembership('a1', 'u-rosa')).toMatchObject({ status: 'active', channelUserId: '555' });
      expect(store.listMemberships('a1').map((m) => m.userId).sort()).toEqual(['u-rosa', 'u1']);
      expect(store.pairingWindows('a1')).toEqual([]);
      expect(waitingInvitees(store, 'a1', 'telegram', '555')).toEqual([]);
      expect(provider.execLog.some((a) => a[0] === 'message' && a[1] === 'send' && a.includes('555'))).toBe(true);
    });

    it('nobody is offered for an invite that names no one, a knock window, or a seat already linked; a plain let-in works as before', async () => {
      for (const arrange of [
        (store: Store) => invited(store, 'u-rosa', null),
        (store: Store) => { store.openPairingWindow('a1', soon(), 'knock:made-up-invite', { expect: 'rosa_made_up', kind: 'telegram' }); },
        (store: Store) => { invited(store); store.bindMembershipChannelUser('a1', 'u-rosa', '777'); },
      ]) {
        const { store, provider, opts } = await setup();
        arrange(store);
        expect(waitingInvitees(store, 'a1', 'telegram', '555')).toEqual([]);
        const res = await admitMember({ store, provider }, opts);
        expect(res.userId).toMatch(/^member-/);
        expect(res.linkedInvitee).toBeUndefined();
      }
    });

    it.each([['Guest', 'Guest'], ['Rosa', 'Rosa'], ['Rosa', 'Ben']])('withholds seats named %s and %s with the same handle while a plain approval preserves both windows', async (first, second) => {
      const { store, provider, opts } = await setup();
      const generations = ['first', 'second'].map(id => {
        const generation = invited(store, id, 'same_handle');
        store.rawDb().prepare('UPDATE memberships SET display_name = ? WHERE user_id = ?').run(id === 'first' ? first : second, id);
        return generation;
      });
      expect(waitingInvitees(store, 'a1', 'telegram', '555')).toEqual([]);
      await expect(admitMember({ store, provider }, { ...opts, asMember: 'first', generation: generations[0] })).rejects.toThrow(/no longer waiting/);
      store.openPairingWindow('a1', soon(), 'second', { expect: 'distinct_handle', generation: generations[1] });
      expect(waitingInvitees(store, 'a1', 'telegram', '555')).toHaveLength(2);
      const separate = await admitMember({ store, provider }, opts);
      expect(store.getActiveMembershipByChannelUser('a1', '555')?.userId).toBe(separate.userId);
      expect(separate.userId).toMatch(/^member-/);
      expect(store.memberIdentities('a1', 'first')).toEqual({});
      expect(store.memberIdentities('a1', 'second')).toEqual({});
      expect(store.pairingWindows('a1').map(w => w.generation).sort()).toEqual(generations.sort());
    });

    it.each(['owner', 'member'])('a returning %s cannot be offered or approved as the named invitee', async who => {
      const { store, provider, opts } = await setup();
      invited(store);
      const card = waitingInvitees(store, 'a1', 'telegram', '555')[0]!;
      expect(card.userId).toBe('u-rosa');
      if (who === 'owner') store.setAccountTelegram('u1', '555');
      else store.insertMembership({ id: 'm2', agentId: 'a1', userId: 'u2', role: 'user', channelUserId: '555', status: 'active' });
      expect(waitingInvitees(store, 'a1', 'telegram', '555')).toEqual([]);
      await expect(admitMember({ store, provider }, { ...opts, asMember: card.userId, generation: card.generation })).rejects.toThrow(/no longer waiting/);
      expect(provider.execLog.some(a => a[0] === 'pairing' && a[1] === 'approve')).toBe(false);
      expect(store.pairingWindows('a1').map(w => w.openedFor)).toEqual(['u-rosa']);
    });

    it('an invite that is no longer waiting for that person is refused before anything is approved', async () => {
      const { store, provider, opts } = await setup();
      const generation = invited(store);
      await expect(admitMember({ store, provider }, { ...opts, asMember: 'u-someone-else', generation })).rejects.toBeInstanceOf(AdmitError);
      store.closePairingWindow('a1');
      const replacement = store.openPairingWindow('a1', soon(), 'u-rosa', { expect: 'rosa_new' });
      await expect(admitMember({ store, provider }, { ...opts, asMember: 'u-rosa', generation })).rejects.toThrow(/no longer waiting/);
      expect(store.pairingWindows('a1').map(w => w.generation)).toEqual([replacement]);
      expect(provider.execLog.some((a) => a.join(' ').startsWith('pairing approve'))).toBe(false);
      expect(store.listAllowedChannelUserIds('a1')).toEqual([]);
    });
  });

  it('does not mint a second membership when the sender is already a member', async () => {
    const { store, provider, opts } = await setup();
    store.insertMembership({
      id: 'm2', agentId: 'a1', userId: 'u2', role: 'user',
      displayName: 'Grandma', channelUserId: '555', status: 'active',
    });
    const res = await admitMember({ store, provider }, opts);
    expect(res).toMatchObject({ userId: 'u2', alreadyMember: true });
    expect(store.listMemberships('a1').filter((m) => m.channelUserId === '555')).toHaveLength(1);
    expect(provider.execLog.some((a) => a[0] === 'message')).toBe(false);
  });

  it('binds the OWNER seat (no member copy) when the owner messages their own agent', async () => {
    // Owner u1's Telegram id 555 is already known from another agent, and this
    // agent's owner seat was never bound (a pre-pair-once agent). Approving the
    // owner's own pairing request must claim the owner seat, not mint a
    // "member" duplicate of the owner.
    const { store, provider, opts } = await setup();
    store.insertAgent({
      id: 'other', ownerId: 'u1', name: 'Other', slug: 'other', state: 'RUNNING',
      aiProfileId: 'p', hostId: 'h', persona: '', sharedMemory: false,
      createdAt: 'now', updatedAt: 'now',
    });
    store.insertMembership({ id: 'mo', agentId: 'other', userId: 'u1', role: 'owner', channelUserId: '555', status: 'active' });
    expect(store.knownChannelUserId('u1')).toBe('555');

    const res = await admitMember({ store, provider }, opts);
    expect(res).toMatchObject({ userId: 'u1', alreadyMember: true }); // the owner, not a new member
    // Owner seat on a1 is now bound; no member-* row was created.
    expect(store.getMembership('a1', 'u1')!.channelUserId).toBe('555');
    expect(store.listMemberships('a1')).toHaveLength(1); // owner only
    expect(store.listMemberships('a1').every((m) => m.role === 'owner')).toBe(true);
  });

  it('rejects a code that is no longer pending', async () => {
    const { store, provider, opts } = await setup();
    await expect(admitMember({ store, provider }, { ...opts, code: 'GONE' })).rejects.toBeInstanceOf(
      AdmitError,
    );
    expect(store.listMemberships('a1')).toHaveLength(1); // owner only
  });

  it('a read of the requests that fails is said to be one, on every app, not "no longer pending" (HB-1050)', async () => {
    const { store, provider, opts } = await setup();
    for (const out of [{ code: 1, stdout: '', stderr: 'docker exec: connection reset' }, { code: 0, stdout: JSON.stringify({ version: 1, requests: [], unread: ['db'] }), stderr: '' }]) {
      provider.execResponses.set('sh', out);
      for (const kind of ['telegram', 'discord'] as const) {
        const err = await admitMember({ store, provider }, { ...opts, kind }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(AdmitError);
        expect(err).toMatchObject({ status: 502, userMessage: "Couldn't read the requests waiting at the agent's door just now — try again in a moment." });
      }
    }
    expect(store.listMemberships('a1')).toHaveLength(1); // owner only
  });

  it('still admits when the welcome message fails to send', async () => {
    const { store, provider, opts } = await setup();
    provider.execResponses.set('message send', { code: 1, stdout: '', stderr: 'boom' });
    const res = await admitMember({ store, provider }, opts);
    expect(res.alreadyMember).toBe(false);
    expect(store.getMembership('a1', res.userId)?.status).toBe('active');
  });
});

describe('revokeMember', () => {
  async function withMember() {
    const s = await setup();
    s.store.insertChannel({
      id: 'c1', agentId: 'a1', kind: 'telegram', accountId: 'MixedCaseBot',
      secretRef: 'chan/a1', deepLink: 'https://t.me/MixedCaseBot', createdAt: 'now',
    });
    s.store.setAgentRuntimeRef('a1', s.opts.runtimeRef);
    await s.provider.start(s.opts.runtimeRef);
    s.store.setAgentState('a1', 'RUNNING');
    s.store.insertMembership({
      id: 'm2', agentId: 'a1', userId: 'u2', role: 'user',
      displayName: 'Gran', channelUserId: '555', status: 'active',
    });
    return s;
  }

  it('revokes and scrubs the lowercased allowlist file on the volume', async () => {
    const { store, provider } = await withMember();
    await revokeMember({ store, provider }, 'a1', 'u2');
    expect(store.getMembership('a1', 'u2')!.status).toBe('revoked');
    expect(store.listAllowedChannelUserIds('a1')).toEqual([]);
    // On the VOLUME, not via exec into the container: the credentials file is
    // what actually admits people (OpenClaw unions it with config), and this
    // path also works while the agent is stopped. No restart needed — the
    // runtime re-reads the file per message.
    const sh = provider.execLog.find((a) => a[0] === 'sh-volume')!;
    expect(sh[1]).toContain('mixedcasebot'); // lowercased account id
    expect(sh[1]).toContain('allowFrom.json');
    expect(sh[1]).toContain('555');
    expect(provider.runtimes.get('mock://a1')!.phase).toBe('running'); // untouched
  });

  it('scrubs the allowlist even when the agent is stopped', async () => {
    const { store, provider } = await withMember();
    await provider.stop('mock://a1');
    store.setAgentState('a1', 'STOPPED');
    await revokeMember({ store, provider }, 'a1', 'u2');
    // Before the one-shot-container fix this path failed (docker exec needs a
    // running container) with advice to rebuild — which would NOT have
    // revoked: the file survives rebuilds on the volume.
    expect(provider.execLog.some((a) => a[0] === 'sh-volume')).toBe(true);
    expect(store.getMembership('a1', 'u2')!.status).toBe('revoked');
  });

  it("refuses to remove the owner and is idempotent on re-revoke", async () => {
    const { store, provider } = await withMember();
    await expect(revokeMember({ store, provider }, 'a1', 'o')).rejects.toBeInstanceOf(RevokeError);
    await revokeMember({ store, provider }, 'a1', 'u2');
    const callsAfterFirst = provider.execLog.length;
    await revokeMember({ store, provider }, 'a1', 'u2'); // no second surgery
    expect(provider.execLog.length).toBe(callsAfterFirst);
  });

  it.each(['null', '[null]', '[{"channel":"telegram","acct":"default","id":"555"}]'])(
    'leaves the member active and retryable when the scrub receives malformed targets %s', async targets => {
      const { store, provider } = await withMember();
      const run = provider.execShellOnVolume.bind(provider);
      vi.spyOn(provider, 'execShellOnVolume').mockImplementationOnce((ref, script, opts) =>
        run(ref, script.replace(/const targets = .*?;\n/, `const targets = ${targets};\n`), opts));
      await expect(revokeMember({ store, provider }, 'a1', 'u2')).rejects.toThrow(/still be able to chat/);
      expect(store.getMembership('a1', 'u2')!.status).toBe('active');
      await revokeMember({ store, provider }, 'a1', 'u2');
      expect(store.getMembership('a1', 'u2')!.status).toBe('revoked');
    },
  );

  it('scrubs BOTH the credentials file and openclaw.json config allowlist', async () => {
    const { store, provider } = await withMember();
    await revokeMember({ store, provider }, 'a1', 'u2');
    const sh = provider.execLog.find((a) => a[0] === 'sh-volume')!;
    // The runtime admits the union of the two, and rebuild re-seeds config
    // from active members — scrubbing only the credentials file left a
    // member baked into config at the last rebuild still able to chat.
    expect(sh[1]).toContain('allowFrom.json');   // credentials file
    expect(sh[1]).toContain('openclaw.json');     // config file
    expect(sh[1]).toContain('555');
    // Lock the deliberate casing asymmetry: the credentials FILENAME is
    // lowercased (OpenClaw's on-disk convention) while the config KEY keeps
    // the original case (matching what configWriter seeds). The account here
    // is 'MixedCaseBot' — both forms must appear, or a "helpful" lowercasing
    // of the config lookup would silently miss every mixed-case bot.
    expect(sh[1]).toContain('mixedcasebot'); // credentials path (lowercased)
    expect(sh[1]).toContain('MixedCaseBot'); // config account key (original case)
  });

  it('skips runtime surgery for a member with no telegram identity', async () => {
    const { store, provider } = await withMember();
    store.insertMembership({ id: 'm3', agentId: 'a1', userId: 'u3', role: 'user', status: 'active' });
    await revokeMember({ store, provider }, 'a1', 'u3');
    expect(provider.execLog.some((a) => a[0] === 'sh-volume')).toBe(false);
  });
});

describe('denyPairing', () => {

  it('reports denied when the surgery removed a request, on the volume', async () => {
    const { store, provider, opts } = await setup();
    provider.execResponses.set('sh-volume', { code: 0, stdout: '1\n', stderr: '' });
    const out = await denyPairing({ store, provider }, { agentId: 'a1', runtimeRef: opts.runtimeRef, code: 'CODE1' });
    expect(out).toEqual({ denied: true });
    // Volume surgery (works on a stopped agent), against the pairing store.
    const sh = provider.execLog.find((a) => a[0] === 'sh-volume')!;
    expect(sh[1]).toContain('telegram-pairing.json');
    expect(sh[1]).toContain('CODE1');
  });

  it('reports denied:false when the request was already gone', async () => {
    const { store, provider, opts } = await setup();
    provider.execResponses.set('sh-volume', { code: 0, stdout: '0\n', stderr: '' });
    expect(await denyPairing({ store, provider }, { agentId: 'a1', runtimeRef: opts.runtimeRef, code: 'CODE1' }))
      .toEqual({ denied: false });
  });

  it('throws (retryable) when the surgery fails', async () => {
    const { store, provider, opts } = await setup();
    provider.execResponses.set('sh-volume', { code: 1, stdout: '', stderr: 'boom' });
    await expect(denyPairing({ store, provider }, { agentId: 'a1', runtimeRef: opts.runtimeRef, code: 'CODE1' }))
      .rejects.toBeInstanceOf(AdmitError);
  });

  it('refuses a malformed code without touching the volume', async () => {
    const { store, provider, opts } = await setup();
    await expect(denyPairing({ store, provider }, { agentId: 'a1', runtimeRef: opts.runtimeRef, code: 'nope; rm -rf /' }))
      .rejects.toBeInstanceOf(AdmitError);
    expect(provider.execLog.some((a) => a[0] === 'sh-volume')).toBe(false);
  });

  // The script is the whole feature — OpenClaw has no deny verb — so run the
  // REAL emitted script against a real file and prove it edits it correctly.
  it('the emitted script removes exactly the named request and leaves the rest', async () => {
    const { store, provider, opts } = await setup();
    await denyPairing({ store, provider }, { agentId: 'a1', runtimeRef: opts.runtimeRef, code: 'CODE1' });
    const script = provider.execLog.find((a) => a[0] === 'sh-volume')![1]!;

    const dir = readerHome('acl-deny-');
    try {
      mkdirSync(join(dir, 'credentials'));
      const file = join(dir, 'credentials', 'telegram-pairing.json');
      writeFileSync(file, JSON.stringify({
        version: 1,
        requests: [
          { id: '111', code: 'CODE1', meta: { username: 'gran' } },
          { id: '222', code: 'KEEPME', meta: { username: 'other' } },
        ],
      }, null, 2));

      // The whole of /home/node/.openclaw is the fixture folder, the pairing database's path included (never the real one).
      expect(putPath(script, '/home/node/.openclaw', '.')).not.toContain('/home/');
      const out = runInFolder(script, dir);
      expect(out.trim()).toBe('1'); // one request removed

      const after = JSON.parse(readFileSync(file, 'utf8'));
      expect(after.requests.map((r: any) => r.code)).toEqual(['KEEPME']); // only the target went
      expect(after.version).toBe(1);                                     // rest of the file intact
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the emitted script is a no-op when the pairing file does not exist', async () => {
    const { store, provider, opts } = await setup();
    await denyPairing({ store, provider }, { agentId: 'a1', runtimeRef: opts.runtimeRef, code: 'CODE1' });
    const script = provider.execLog.find((a) => a[0] === 'sh-volume')![1]!;
    const dir = readerHome('acl-deny-');
    try {
      expect(putPath(script, '/home/node/.openclaw', '.')).not.toContain('/home/');
      const out = runInFolder(script, dir);
      expect(out.trim()).toBe('0');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('"That\'s me — link & approve" (account-level Telegram link)', () => {
  it('refuses an identity claimed by another account while approval is in flight (HB-0718)', async () => {
    const { store, provider, opts } = await setup();
    const exec = provider.exec.bind(provider);
    provider.exec = async (runtimeRef, args, options) => {
      const result = await exec(runtimeRef, args, options);
      if (args[0] === 'pairing' && args[1] === 'approve') store.setAccountTelegram('other-owner', '555');
      return result;
    };
    await expect(admitMember({ store, provider }, { ...opts, asSelf: true })).rejects.toBeInstanceOf(AdmitError);
    expect(store.accountTelegram('u1')).toBeUndefined();
    expect(store.accountTelegram('other-owner')).toBe('555');
    expect(store.getMembership('a1', 'u1')?.channelUserId).toBeUndefined();
    expect(store.listMemberships('a1')).toHaveLength(1);
    expect(provider.execLog.some((args) => args[0] === 'sh-volume' && args[1]!.includes('555'))).toBe(true);
  });

  it('refuses a second owner identity before approval instead of reporting a false link (HB-0718)', async () => {
    const { store, provider, opts } = await setup();
    store.bindMembershipChannelUser('a1', 'u1', '777');
    store.setAccountTelegram('u1', '777');
    await expect(admitMember({ store, provider }, { ...opts, asSelf: true })).rejects.toBeInstanceOf(AdmitError);
    expect(store.accountTelegram('u1')).toBe('777');
    expect(store.getMembership('a1', 'u1')?.channelUserId).toBe('777');
    expect(provider.execLog.some((args) => args[0] === 'pairing' && args[1] === 'approve')).toBe(false);
  });

  it('reports cleanup failure without persisting the refused account identity (HB-0718)', async () => {
    const { store, provider, opts } = await setup();
    const exec = provider.exec.bind(provider);
    provider.exec = async (ref, args, options) => {
      const result = await exec(ref, args, options);
      if (args[0] === 'pairing' && args[1] === 'approve') store.setAccountTelegram('other-owner', '555');
      return result;
    };
    provider.execShellOnVolume = async () => { throw new Error('unreachable'); };
    await expect(admitMember({ store, provider }, { ...opts, asSelf: true })).rejects.toThrow('approval could not be removed');
    expect(store.accountTelegram('u1')).toBeUndefined();
  });

  it('preserves another active member\'s approval when an owner link is refused late (HB-0718)', async () => {
    const { store, provider, opts } = await setup();
    store.insertMembership({ id: 'existing', agentId: 'a1', userId: 'u2', role: 'user', status: 'active', channelUserId: '555' });
    const exec = provider.exec.bind(provider);
    provider.exec = async (ref, args, options) => {
      const result = await exec(ref, args, options);
      if (args[0] === 'pairing' && args[1] === 'approve') store.setAccountTelegram('other-owner', '555');
      return result;
    };
    await expect(admitMember({ store, provider }, { ...opts, asSelf: true })).rejects.toBeInstanceOf(AdmitError);
    expect(store.getMembership('a1', 'u2')?.status).toBe('active');
    expect(provider.execLog.some((a) => a[0] === 'sh-volume')).toBe(false);
  });

  it('rolls back account linking and duplicate absorption if the final owner binding fails (HB-0718)', async () => {
    const { store, provider, opts } = await setup();
    store.insertMembership({ id: 'existing', agentId: 'a1', userId: 'u2', role: 'user', status: 'active', channelUserId: '555' });
    store.bindMembershipChannelUser = () => false;
    await expect(admitMember({ store, provider }, { ...opts, asSelf: true })).rejects.toBeInstanceOf(AdmitError);
    expect(store.accountTelegram('u1')).toBeUndefined();
    expect(store.getMembership('a1', 'u1')?.channelUserId).toBeUndefined();
    expect(store.getMembership('a1', 'u2')?.channelUserId).toBe('555');
    expect(provider.execLog.some((a) => a[0] === 'sh-volume')).toBe(false);
  });

  it('asSelf binds the owner seat, links the ACCOUNT, and future agents auto-admit', async () => {
    const { store, provider, opts } = await setup();
    const res = await admitMember({ store, provider }, { ...opts, asSelf: true });

    // The owner seat is bound — NOT a second member named from Telegram.
    expect(res).toMatchObject({ userId: 'u1', displayName: 'You', channelUserId: '555' });
    expect(store.listMemberships('a1').filter((m) => m.role !== 'owner')).toHaveLength(0);
    expect(store.getMembership('a1', 'u1')).toMatchObject({ channelUserId: '555' });

    // The account-level link exists and drives knownChannelUserId — even with
    // every membership gone (the flaw in the old inference).
    expect(store.accountTelegram('u1')).toBe('555');
    store.deleteMemberships('a1');
    expect(store.knownChannelUserId('u1')).toBe('555');
  });

  it('asSelf absorbs the duplicate member a pre-link approval minted', async () => {
    const { store, provider, opts } = await setup();
    // The scenario: fresh account approved itself normally first → duplicate
    // member "Robin" alongside the unbound owner seat.
    store.insertMembership({
      id: 'dup', agentId: 'a1', userId: 'member-x', role: 'user',
      displayName: 'Robin', channelUserId: '555', status: 'active',
    });
    // A second agent of the same owner with an unbound seat gets bound too.
    store.insertAgent({
      id: 'a2', ownerId: 'u1', name: 'Second', slug: 'a2', state: 'RUNNING',
      aiProfileId: 'p', hostId: 'h', persona: '', sharedMemory: false,
      createdAt: 'now', updatedAt: 'now',
    });
    store.insertMembership({ id: 'm9', agentId: 'a2', userId: 'u1', role: 'owner', status: 'active' });

    await admitMember({ store, provider }, { ...opts, asSelf: true });

    // Duplicate gone; both owner seats bound; allowlists still carry the id.
    expect(store.listMemberships('a1').map((m) => m.role)).toEqual(['owner']);
    expect(store.getMembership('a2', 'u1')).toMatchObject({ channelUserId: '555' });
    expect(store.listAllowedChannelUserIds('a1')).toEqual(['555']);
    expect(store.listAllowedChannelUserIds('a2')).toEqual(['555']);
  });

  it('without asSelf a fresh account still mints a member (the informed default)', async () => {
    const { store, provider, opts } = await setup();
    const res = await admitMember({ store, provider }, opts);
    expect(res.displayName).toBe('Grandma'); // could genuinely BE grandma
    expect(store.accountTelegram('u1')).toBeUndefined(); // no silent linking
  });

  it('unlink stops future auto-admit but keeps existing bindings', async () => {
    const { store, provider, opts } = await setup();
    await admitMember({ store, provider }, { ...opts, asSelf: true });
    store.setAccountTelegram('u1', null);
    expect(store.accountTelegram('u1')).toBeUndefined();
    // the existing owner seat keeps its binding (existing agents keep working)
    expect(store.getMembership('a1', 'u1')).toMatchObject({ channelUserId: '555' });
    // ...but the membership fallback must not infer the unlinked id back, or
    // every new agent (and its cron targets) would still be seeded with it
    expect(store.knownChannelUserId('u1')).toBeUndefined();
  });

  it('unlink forgets an id that was only inferred from owner seats, and a re-link lifts it', async () => {
    const { store } = await setup();
    // A pre-link account: no account-level link, two seats bound to two ids.
    store.bindMembershipChannelUser('a1', 'u1', '555');
    store.insertAgent({
      id: 'a2', ownerId: 'u1', name: 'Second', slug: 'a2', state: 'RUNNING',
      aiProfileId: 'p', hostId: 'h', persona: '', sharedMemory: false,
      createdAt: 'now', updatedAt: 'now',
    });
    store.insertMembership({ id: 'm9', agentId: 'a2', userId: 'u1', role: 'owner', status: 'active', channelUserId: '444' });
    expect(store.knownChannelUserId('u1')).toBeDefined();
    store.setAccountTelegram('u1', null);
    // neither comes back by inference
    expect(store.knownChannelUserId('u1')).toBeUndefined();
    // a seat bound AFTER the unlink is inferred as before
    store.insertAgent({
      id: 'a3', ownerId: 'u1', name: 'Third', slug: 'a3', state: 'RUNNING',
      aiProfileId: 'p', hostId: 'h', persona: '', sharedMemory: false,
      createdAt: 'now', updatedAt: 'now',
    });
    store.insertMembership({ id: 'm10', agentId: 'a3', userId: 'u1', role: 'owner', status: 'active', channelUserId: '666' });
    expect(store.knownChannelUserId('u1')).toBe('666');
    // linking an unlinked id again makes it known again
    store.setAccountTelegram('u1', '555');
    expect(store.knownChannelUserId('u1')).toBe('555');
  });
});

describe('announceToMembers', () => {
  it('DMs every active member with a bound Telegram id, skipping unbound seats', async () => {
    const { store, provider, opts } = await setup();
    // owner seat unbound (no channelUserId) + two bound members + one revoked
    store.insertMembership({ id: 'b1', agentId: 'a1', userId: 'x1', role: 'user', channelUserId: '111', status: 'active' });
    store.insertMembership({ id: 'b2', agentId: 'a1', userId: 'x2', role: 'user', channelUserId: '222', status: 'active' });
    store.insertMembership({ id: 'b3', agentId: 'a1', userId: 'x3', role: 'user', channelUserId: '333', status: 'revoked' });

    const sent = await announceToMembers({ store, provider }, {
      agentId: 'a1', runtimeRef: opts.runtimeRef, accountId: 'bot',
      text: '🏷 This bot is now named "Fam".',
    });
    expect(sent).toBe(2);
    const targets = provider.execLog
      .filter((a) => a[0] === 'message' && a[1] === 'send')
      .map((a) => a[a.indexOf('--target') + 1]);
    expect(targets.sort()).toEqual(['111', '222']); // not the unbound owner, not the revoked
    // the message rode along
    expect(provider.execLog.find((a) => a[0] === 'message')!.at(-1)).toContain('now named');
  });

  it('a failed send never throws — announcements must not fail the rename', async () => {
    const { store, provider, opts } = await setup();
    store.insertMembership({ id: 'b1', agentId: 'a1', userId: 'x1', role: 'user', channelUserId: '111', status: 'active' });
    provider.execResponses.set('message send', { code: 1, stdout: '', stderr: 'boom' });
    const sent = await announceToMembers({ store, provider }, {
      agentId: 'a1', runtimeRef: opts.runtimeRef, accountId: 'bot', text: 'x',
    });
    expect(sent).toBe(0); // reported honestly, thrown never
  });
});

describe('revoking across channels', () => {
  // Run the REAL emitted script against real files: the scrub is what revokes.
  async function member() {
    const s = await setup();
    s.store.insertChannel({ id: 'ct', agentId: 'a1', kind: 'telegram', accountId: 'FamBot', secretRef: 'x', deepLink: 'x', createdAt: 'now' });
    s.store.insertChannel({ id: 'cs', agentId: 'a1', kind: 'slack', accountId: 'U0BOT', secretRef: 'y', deepLink: 'y', createdAt: 'now' });
    s.store.insertChannel({ id: 'cd', agentId: 'a1', kind: 'discord', accountId: '1', secretRef: 'z', deepLink: 'z', createdAt: 'now' });
    s.store.setAgentRuntimeRef('a1', s.opts.runtimeRef);
    s.store.insertMembership({ id: 'm2', agentId: 'a1', userId: 'u2', role: 'user', displayName: 'Gran', channelUserId: '555', status: 'active' });
    s.store.bindMemberIdentity('a1', 'u2', 'slack', 'U0GRAN');
    s.store.bindMemberIdentity('a1', 'u2', 'discord', DISCORD_ID);
    return s;
  }

  it('one script scrubs Telegram, Slack and Discord, files and config', async () => {
    const { store, provider } = await member();
    await revokeMember({ store, provider }, 'a1', 'u2');
    const script = provider.execLog.find((a) => a[0] === 'sh-volume')![1]!;
    const dir = readerHome('revoke-');
    try {
      mkdirSync(join(dir, 'credentials'));
      const cred = (n: string, ids: string[]) => writeFileSync(join(dir, 'credentials', n), JSON.stringify({ version: 1, allowFrom: ids }));
      cred('telegram-fambot-allowFrom.json', ['555', '777']);
      cred('slack-hatchabot-allowFrom.json', ['U0GRAN', 'U0OWNER']);
      cred('discord-hatchabot-allowFrom.json', ['123456789012345678']);
      writeFileSync(join(dir, 'openclaw.json'), JSON.stringify({ channels: {
        telegram: { accounts: { FamBot: { allowFrom: ['555', '777'] } } },
        slack: { accounts: { hatchabot: { allowFrom: ['U0GRAN', 'U0OWNER'] } } },
        discord: { accounts: { hatchabot: { allowFrom: ['123456789012345678'] } } },
      } }));
      runInFolder(script, dir);
      const read = (n: string) => JSON.parse(readFileSync(join(dir, n), 'utf8'));
      expect(read('credentials/telegram-fambot-allowFrom.json').allowFrom).toEqual(['777']);
      expect(read('credentials/slack-hatchabot-allowFrom.json').allowFrom).toEqual(['U0OWNER']);
      expect(read('credentials/discord-hatchabot-allowFrom.json').allowFrom).toEqual([]);
      const cfg = read('openclaw.json').channels;
      expect(cfg.telegram.accounts.FamBot.allowFrom).toEqual(['777']);
      expect(cfg.slack.accounts.hatchabot.allowFrom).toEqual(['U0OWNER']);
      expect(cfg.discord.accounts.hatchabot.allowFrom).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(store.getMembership('a1', 'u2')!.status).toBe('revoked');
    expect(store.listAllowedChannelUserIds('a1', 'slack')).toEqual([]);
  });

  it('takes their id out of the app-wide allowFrom and groupAllowFrom and an account\'s groupAllowFrom too, leaving the others', async () => {
    const { store, provider } = await member();
    await revokeMember({ store, provider }, 'a1', 'u2');
    const script = provider.execLog.find((a) => a[0] === 'sh-volume')![1]!;
    const dir = readerHome('revoke-');
    try {
      // OpenClaw admits ids from all of these (the access overview reads them: accessProbeScript).
      writeFileSync(join(dir, 'openclaw.json'), JSON.stringify({ channels: {
        telegram: { allowFrom: ['555', '777'], groupAllowFrom: ['telegram:555', '777'],
          accounts: { FamBot: { allowFrom: ['777'], groupAllowFrom: ['555', '778'] }, OtherBot: { groupAllowFrom: ['555'] } } },
        slack: { allowFrom: ['U0GRAN'], groupAllowFrom: ['U0OWNER', 'U0GRAN'], accounts: { hatchabot: { groupAllowFrom: ['U0GRAN'] } } },
        discord: { groupAllowFrom: ['123456789012345678', '223456789012345678'], accounts: { hatchabot: {} } },
      } }));
      runInFolder(script, dir);
      const cfg = JSON.parse(readFileSync(join(dir, 'openclaw.json'), 'utf8')).channels;
      expect(cfg.telegram.allowFrom).toEqual(['777']);
      expect(cfg.telegram.groupAllowFrom).toEqual(['777']);
      expect(cfg.telegram.accounts.FamBot).toEqual({ allowFrom: ['777'], groupAllowFrom: ['778'] });
      // Another bot's own list is not this member's account: left as it is.
      expect(cfg.telegram.accounts.OtherBot.groupAllowFrom).toEqual(['555']);
      expect(cfg.slack.allowFrom).toEqual([]);
      expect(cfg.slack.groupAllowFrom).toEqual(['U0OWNER']);
      expect(cfg.slack.accounts.hatchabot.groupAllowFrom).toEqual([]);
      expect(cfg.discord.groupAllowFrom).toEqual(['223456789012345678']);
      expect(cfg.discord.accounts.hatchabot).toEqual({});
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a Slack-only member is scrubbed too (they have no Telegram id)', async () => {
    const { store, provider } = await member();
    store.insertMembership({ id: 'm3', agentId: 'a1', userId: 'u3', role: 'user', status: 'active' });
    store.bindMemberIdentity('a1', 'u3', 'slack', 'U0SIS');
    await revokeMember({ store, provider }, 'a1', 'u3');
    const script = provider.execLog.find((a) => a[0] === 'sh-volume')![1]!;
    expect(script).toContain('U0SIS');
    expect(script).toContain('slack-hatchabot-allowFrom.json');
    expect(script).not.toContain('telegram-');
  });

  it('refuses to put an odd-looking id anywhere near a shell', async () => {
    const { store, provider } = await member();
    store.insertMembership({ id: 'm4', agentId: 'a1', userId: 'u4', role: 'user', status: 'active' });
    store.bindMemberIdentity('a1', 'u4', 'slack', "U0X'; rm -rf /");
    await expect(revokeMember({ store, provider }, 'a1', 'u4')).rejects.toBeInstanceOf(RevokeError);
    expect(provider.execLog.some((a) => a[0] === 'sh-volume')).toBe(false);
    expect(store.getMembership('a1', 'u4')!.status).toBe('active');
  });
});

describe('admitting on Slack and Discord', () => {
  function roomKnock(provider: MockProvider, sender: string, code: string, duringRooms = () => {}) {
    provider.execResponses.set('sh', { code: 0, stdout: JSON.stringify({ requests: [{ id: sender, code }] }), stderr: '' });
    const exec = provider.execShellOnVolume.bind(provider);
    provider.execShellOnVolume = async (ref, script, options) => {
      const result = await exec(ref, script, options);
      if (script.includes('const chRooms = cfg.channels')) duringRooms();
      return result;
    };
  }

  it.each(['discord', 'slack'] as const)('a linked sender is never offered another seat on %s', async kind => {
    const { store, provider, opts } = await setup();
    const sender = kind === 'slack' ? 'U0GRAN' : DISCORD_ID;
    store.insertMembership({ id: 'seat', agentId: 'a1', userId: 'invited', role: 'user', status: 'active' });
    const generation = store.openPairingWindow('a1', new Date(Date.now() + 60_000).toISOString(), 'invited', { kind, expect: 'invited' });
    roomKnock(provider, sender, opts.code);
    expect(waitingInvitees(store, 'a1', kind, sender).map(person => person.userId)).toEqual(['invited']);
    store.bindMemberIdentity('a1', 'u1', kind, sender);
    expect(waitingInvitees(store, 'a1', kind, sender)).toEqual([]);
    await expect(admitMember({ store, provider }, { ...opts, kind, asMember: 'invited', generation })).rejects.toThrow(/no longer waiting/);
    expect(provider.execLog.some(a => a[0] === 'pairing' && a[1] === 'approve')).toBe(false);
  });

  it('rechecks a chosen Slack seat after granting room access and takes back a stale approval', async () => {
    const { store, provider, opts } = await setup();
    store.insertMembership({ id: 'seat', agentId: 'a1', userId: 'invited', role: 'user', status: 'active' });
    const generation = store.openPairingWindow('a1', new Date(Date.now() + 60_000).toISOString(), 'invited', { kind: 'slack', expect: 'invited' });
    let replacement: string | undefined;
    roomKnock(provider, 'U0GRAN', opts.code, () => {
      store.closePairingWindow('a1', 'slack:invited');
      replacement = store.openPairingWindow('a1', new Date(Date.now() + 60_000).toISOString(), 'invited', { kind: 'slack', expect: 'replacement' });
    });
    await expect(admitMember({ store, provider }, { ...opts, kind: 'slack', accountId: 'hatchabot', asMember: 'invited', generation }))
      .rejects.toThrow(/no longer waiting/);
    expect(store.pairingWindows('a1').map(w => w.generation)).toEqual([replacement]);
    expect(store.memberIdentities('a1', 'invited').slack).toBeUndefined();
    expect(provider.execLog.some(a => a[0] === 'sh-volume' && a[1]?.includes('delete from channel_pairing_allow_entries') && a[1]?.includes('U0GRAN'))).toBe(true);
  });

  it.each(['slack', 'discord'] as const)('refuses %s admission and removes the unbound DM approval when room access fails', async (kind) => {
    const { store, provider, opts } = await setup();
    const id = kind === 'slack' ? 'U0GUEST' : DISCORD_ID;
    provider.execResponses.set('sh', { code: 0, stdout: JSON.stringify({ requests: [{ id, code: 'ROOM1' }] }), stderr: '' });
    const exec = provider.execShellOnVolume.bind(provider);
    provider.execShellOnVolume = async (ref, script, options) => {
      const result = await exec(ref, script, options);
      return script.includes('const chRooms = cfg.channels')
        ? { code: 1, stdout: '', stderr: 'config write failed' }
        : result;
    };
    await expect(admitMember({ store, provider }, { ...opts, kind, accountId: 'hatchabot', code: 'ROOM1' }))
      .rejects.toThrow('Adding access to the rooms failed');
    expect(store.listMemberships('a1')).toHaveLength(1);
    expect(store.getMemberByIdentity('a1', kind, id)).toBeUndefined();
    const scripts = provider.execLog.filter((a) => a[0] === 'sh-volume').map((a) => a[1]!);
    expect(scripts).toHaveLength(2);
    expect(scripts[1]).toContain('const targets =');
    expect(scripts[1]).toContain(id);
    expect(provider.execLog.some((a) => a[0] === 'message')).toBe(false);
  });

  it('removes an unbound approval when the owner seat changes during room access (HB-0718)', async () => {
    const { store, provider, opts } = await setup();
    roomKnock(provider, 'U0GRAN', 'SLK1', () => store.bindMemberIdentity('a1', 'u1', 'slack', 'U0OTHER'));
    await expect(admitMember({ store, provider }, { ...opts, kind: 'slack', accountId: 'hatchabot', code: 'SLK1', asSelf: true })).rejects.toBeInstanceOf(AdmitError);
    expect(store.memberIdentities('a1', 'u1')).toEqual({ slack: 'U0OTHER' });
    const scripts = provider.execLog.filter((a) => a[0] === 'sh-volume').map((a) => a[1]!);
    expect(scripts).toHaveLength(2);
    expect(scripts[1]).toContain('U0GRAN');
    expect(scripts[1]).toContain('delete from channel_pairing_allow_entries');
  });

  it('a new Slack member is created, bound, and welcomed on Slack', async () => {
    const { store, provider, opts } = await setup();
    provider.execResponses.set('sh', { code: 0, stdout: JSON.stringify({ requests: [{ id: 'U0GRAN', code: 'SLK1', meta: { firstName: 'Gran' } }] }), stderr: '' });
    const r = await admitMember({ store, provider }, { ...opts, accountId: 'hatchabot', code: 'SLK1', kind: 'slack' });
    expect(r).toMatchObject({ displayName: 'Gran', channelUserId: 'U0GRAN', alreadyMember: false });
    expect(store.getMemberByIdentity('a1', 'slack', 'U0GRAN')?.userId).toBe(r.userId);
    expect(store.getMembership('a1', r.userId)?.channelUserId).toBeUndefined(); // Telegram untouched
    const argv = provider.execLog.map((a) => a.join(' '));
    expect(argv).toContain('pairing approve slack SLK1 --account hatchabot');
    expect(argv.some((a) => a.includes('message send --channel slack --account hatchabot --target user:U0GRAN'))).toBe(true);
    expect(provider.execLog.find((a) => a[0] === 'sh')![1]).toContain('slack-pairing.json');
  });

  it('"That\'s me" binds the owner seat on that channel', async () => {
    const { store, provider, opts } = await setup();
    provider.execResponses.set('sh', { code: 0, stdout: JSON.stringify({ requests: [{ id: '123456789012345678', code: 'DSC1' }] }), stderr: '' });
    const r = await admitMember({ store, provider }, { ...opts, accountId: 'hatchabot', code: 'DSC1', kind: 'discord', asSelf: true });
    expect(r).toMatchObject({ userId: 'u1', alreadyMember: true });
    expect(store.memberIdentities('a1', 'u1')).toEqual({ discord: DISCORD_ID });
    const runtimeCalls = provider.execLog.length;
    store.adoptLocalOwnerData('acct-new', 'u1');
    expect(store.listAllowedChannelUserIds('a1', 'discord')).toEqual([DISCORD_ID]);
    expect(provider.execLog).toHaveLength(runtimeCalls);
    expect(store.adoptionRecovery.pending('acct-new', 'discord', DISCORD_ID)).toBe(true);
    await admitMember({ store, provider }, { ...opts, accountId: 'hatchabot', code: 'DSC1', kind: 'discord', asSelf: true });
    expect(store.adoptionRecovery.pending('acct-new', 'discord', DISCORD_ID)).toBe(false);
  });
});

describe('removing a member clears their room access too (night review)', () => {
  it('the revoke script drops them from Discord server and Slack channel user lists', async () => {
    const Database = (await import('better-sqlite3')).default;
    const { Store } = await import('../src/store/store.js');
    const { revokeMember } = await import('../src/orchestrator/members/members.js');
    const store = new Store(new Database(':memory:'));
    store.insertHost({ id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'b', settings: {}, createdAt: 'now' } as never);
    store.insertAgent({ id: 'a1', ownerId: 'o', name: 'A', slug: 'a', state: 'STOPPED', aiProfileId: 'p', hostId: 'h1', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now', runtimeRef: 'r1' } as never);
    store.insertMembership({ id: 'm1', agentId: 'a1', userId: 'u2', role: 'user', status: 'active' } as never);
    store.insertChannel({ id: 'c1', agentId: 'a1', kind: 'discord', accountId: 'app1', secretRef: 's', deepLink: 'x', createdAt: 'now' } as never);
    store.bindMemberIdentity('a1', 'u2', 'discord', DISCORD_ID);
    let script = '';
    const provider = { execShellOnVolume: async (_r: string, s: string) => { script = s; return { code: 0, stdout: '', stderr: '' }; } };
    await revokeMember({ store, provider, log: () => {} } as never, 'a1', 'u2');
    const dir = readerHome('rv-');
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, 'credentials'), { recursive: true });
    writeFileSync(join(dir, 'openclaw.json'), JSON.stringify({ channels: { discord: { accounts: { hatchabot: { allowFrom: ['123456789012345678', '999'] } }, guilds: { g1: { users: ['123456789012345678', '999'] } } } } }));
    const js = script.replace(/^node -e '/, '').replace(/'\s*$/, '').replaceAll('/home/node/.openclaw', () => '.');
    execFileSync(process.execPath, ['-e', js], readerOptions(dir));
    const out = JSON.parse(readFileSync(join(dir, 'openclaw.json'), 'utf8'));
    expect(out.channels.discord.guilds.g1.users).toEqual(['999']);
    expect(out.channels.discord.accounts.hatchabot.allowFrom).toEqual(['999']);
    // A room the removed member was the only one in is removed, not left with
    // an empty list (which OpenClaw reads as "anyone").
    writeFileSync(join(dir, 'openclaw.json'), JSON.stringify({ channels: { discord: { accounts: { hatchabot: { allowFrom: ['123456789012345678'] } }, guilds: { g1: { users: ['123456789012345678'] }, g2: { users: ['5'] } } } } }));
    execFileSync(process.execPath, ['-e', js], readerOptions(dir));
    const out2 = JSON.parse(readFileSync(join(dir, 'openclaw.json'), 'utf8'));
    expect(out2.channels.discord.guilds).toEqual({ g2: { users: ['5'] } });
  });
});

// From the 26th audit (2026-09-23): each test is the attack, or the failure, as reported.

const OWNER = 'o';

const H = { 'x-hatchabot-owner': OWNER };

describe('a member of someone else\'s agent', () => {
  it('sees what it can do, not where the owner\'s files are, its env names or its port', async () => {
    const b = await box();
    b.agent('shared', { gatewayPort: 19176, gatewayToken: 'tok' });
    b.store.setAgentSharedPaths('shared', ['/home/robin/condo-documents']);
    b.store.insertMembership({ id: 'm1', agentId: 'shared', userId: 'member', role: 'user', status: 'active' } as never);
    b.store.insertAgentEnv({ id: 'e1', agentId: 'shared', name: 'STRIPE_KEY', secretRef: 'agent-env/e1', createdAt: 'now' } as never);
    const mine = (await b.f.inject({ method: 'GET', url: '/v1/agents/shared', headers: H })).json();
    expect(mine.dataSources[0].hostPath).toBe('/home/robin/condo-documents');
    expect(mine.envVars.map((e: any) => e.name)).toEqual(['STRIPE_KEY']);
    const theirs = (await b.f.inject({ method: 'GET', url: '/v1/agents/shared', headers: { 'x-hatchabot-owner': 'member' } })).json();
    expect(theirs.role).toBe('user');
    expect(theirs.dataSources[0].mountName).toBe('condo-documents'); // what it can read
    expect(theirs.dataSources[0].hostPath).toBeUndefined();          // not where
    expect(theirs.sharedPaths).toBeUndefined();
    expect(theirs.envVars).toEqual([]);
    expect(theirs.gatewayPort).toBeUndefined();
    const list = (await b.f.inject({ method: 'GET', url: '/v1/agents', headers: { 'x-hatchabot-owner': 'member' } })).json();
    expect(list[0].dataSources[0].hostPath).toBeUndefined();
    // Why it did not start names the owner's machines: theirs alone (HB-0416).
    b.store.setAgentState('shared', 'STOPPED');
    b.store.markNotStarted('shared', 'The move to Spare Box failed, and it did not start again on This machine.');
    expect((await b.f.inject({ method: 'GET', url: '/v1/agents/shared', headers: H })).json().stateReason).toMatch(/Spare Box/);
    expect((await b.f.inject({ method: 'GET', url: '/v1/agents/shared', headers: { 'x-hatchabot-owner': 'member' } })).json().stateReason).toBeUndefined();
  });
});

describe('members: adding someone you know who was removed here before (audit #071)', () => {
  it('takes up their old seat, active and linked, instead of failing on a second one', async () => {
    const w = await makeWorld();
    await seedRunningAgent(w, { id: 'a1', name: 'Kitchen' });
    await seedRunningAgent(w, { id: 'a2', name: 'Garden', slug: 'garden', accountId: 'gardenbot',
      members: [{ userId: 'user-maria', displayName: 'Maria', channelUserId: '555' }] });
    w.store.insertMembership({ id: 'm-old', agentId: 'a1', userId: 'user-maria', role: 'user', status: 'active', displayName: 'Maria', channelUserId: '555' });
    w.store.revokeMembership('a1', 'user-maria');
    const offered = await w.f.inject({ method: 'GET', url: '/v1/agents/a1/known-people', headers: as() });
    expect(offered.json()).toContainEqual({ userId: 'user-maria', name: 'Maria', on: ['telegram'] });

    const add = await w.f.inject({ method: 'POST', url: '/v1/agents/a1/members/known', headers: as(), payload: { userId: 'user-maria' } });
    expect(add.statusCode).toBe(200);
    expect(add.json()).toEqual({ added: true, name: 'Maria' });
    expect(w.store.getMembership('a1', 'user-maria')).toMatchObject({ status: 'active', channelUserId: '555', displayName: 'Maria' });
    expect(w.store.listMemberships('a1').filter((m) => m.userId === 'user-maria')).toHaveLength(1);
    // The runtime's allowlist and the seat agree: offered no longer, and a second add is refused.
    expect((await w.f.inject({ method: 'GET', url: '/v1/agents/a1/known-people', headers: as() })).json()).toEqual([]);
    expect((await w.f.inject({ method: 'POST', url: '/v1/agents/a1/members/known', headers: as(), payload: { userId: 'user-maria' } })).statusCode).toBe(404);
  });
});

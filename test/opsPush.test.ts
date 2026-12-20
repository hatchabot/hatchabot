import { describe, expect, it, vi } from 'vitest';
import { AppShutdown } from '../src/util/appShutdown.js';
import { testWorld } from './helpers/testWorld.js';
import { createOwnerNotes } from '../src/orchestrator/ops/ownerNotes.js';
import { slackConnector } from '../src/channels/slack.js';
import { gate } from './support/patchWorld.js';
import { createOpsPush, PushBudget, pushText } from '../src/ops/push.js';

/**
 * The push the retired Telegram management bot used to do, through the
 * management agent's own bot: "something is waiting", one way, confirm in the app.
 */

function stubFetch(calls: Array<{ url: string; body: Record<string, unknown> }>, ok = true) {
  return (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) });
    return new Response(JSON.stringify(ok ? { ok: true } : { ok: false, description: 'Unauthorized' }), {
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
}

describe('pushing "something is waiting" to the owner', () => {
  it('a notification waiting for its bot token cannot send to the old chat after expiry', async () => {
    const shutdown = new AppShutdown(() => {}, 20), lookup = gate();
    const calls: Parameters<typeof stubFetch>[0] = [];
    const push = createOpsPush({ chatId: () => '111', fetchImpl: stubFetch(calls),
      botToken: async () => { lookup.reach(); await lookup.held; return 'fixture-bot'; } });
    const delivery = shutdown.run(() => push.waiting('fixture-owner', 'Unused invite'));
    await lookup.reached;
    try { await shutdown.stop(); } finally { lookup.open(); }
    expect(await delivery).toBe(false);
    expect(calls).toEqual([]);
  });

  it('a store that fails says no and does not reject: its callers fire and forget (HB-0374)', async () => {
    const logs: unknown[] = [];
    const push = createOpsPush({ botToken: async () => 'BOTTOKEN', chatId: () => { throw new Error('database is locked'); }, log: (_e: string, d: unknown) => { logs.push(d); } } as any);
    await expect(push.waiting('o', 'A headline', 'detail')).resolves.toBe(false);
    expect(logs).toHaveLength(1);
  });

  it('sends through the manager\'s bot, to the owner\'s own chat, with where to confirm', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const push = createOpsPush({
      botToken: async () => 'BOTTOKEN',
      chatId: () => '99',
      appUrl: () => 'https://box.example.ts.net',
      fetchImpl: stubFetch(calls),
    });
    expect(await push.waiting('o1', 'Your manager prepared a change.', 'Back up every agent')).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toContain('/botBOTTOKEN/sendMessage');
    expect(calls[0]!.body.chat_id).toBe('99');
    expect(String(calls[0]!.body.text)).toContain('Back up every agent');
    expect(String(calls[0]!.body.text)).toContain('https://box.example.ts.net');
    // No markup parsing: an agent's summary is not trusted as formatting.
    expect(calls[0]!.body.parse_mode).toBeUndefined();
  });

  it('delivers the card only to the linked Slack owner, after rechecking the pending note', async () => {
    const { store, secrets, db } = testWorld();
    try {
      const owner = 'fixture-owner', id = 'manager', secretRef = 'manager/slack';
      store.insertAgent({ id, ownerId: owner, name: 'Manager', slug: id, ops: true, state: 'RUNNING',
        aiProfileId: 'profile', hostId: 'host', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
      store.insertChannel({ id: 'slack', agentId: id, kind: 'slack', accountId: 'app', secretRef, deepLink: 'x', createdAt: 'now' });
      await secrets.put(secretRef, JSON.stringify({ botToken: 'fixture' }));
      let opening = gate();
      const posts: Array<{ channel: string; text: string }> = [];
      const slack = slackConnector(async (url, init) => {
        const body = JSON.parse(String(init?.body));
        if (url.endsWith('/conversations.open')) {
          expect(body.users).toBe('U0OWNER');
          opening.reach(); await opening.held;
          return Response.json({ ok: true, channel: { id: 'fixture-dm' } });
        }
        expect(url).toMatch(/chat\.postMessage$/);
        posts.push(body);
        return Response.json({ ok: true });
      });
      const notes = createOwnerNotes({ store, secrets, connectorFor: kind => kind === 'slack' ? slack : undefined,
        appUrl: () => 'https://box.example.org', log: () => {} });
      store.insertMembership({ id: 'guest', agentId: id, userId: 'guest', role: 'user', status: 'active' });
      store.bindMemberIdentity(id, 'guest', 'slack', 'U0GUEST');
      expect(notes.ownerNoteReach(owner)).toBe(false);
      expect(await notes.opsPush.waiting(owner, 'Waiting')).toBe(false);
      store.insertMembership({ id: 'seat', agentId: id, userId: owner, role: 'owner', status: 'active' });
      store.bindMemberIdentity(id, owner, 'slack', 'U0OWNER');
      expect(notes.ownerNoteReach(owner, 'slack')).toBe(true);
      expect(notes.ownerNoteReach(owner)).toBe(false);
      expect(await notes.taskNotePush.waiting(owner, 'Existing Telegram subscription')).toBe(false);
      for (const change of ['cancel', 'unlink']) {
        opening = gate();
        let pending = true;
        const delivery = notes.opsPush.waiting(owner, 'Private card', undefined, { beforeSend: () => pending });
        await opening.reached;
        if (change === 'cancel') pending = false;
        else store.unbindMemberIdentity(id, owner, 'slack');
        opening.open();
        expect(await delivery).toBe(false);
        expect(posts).toEqual([]);
      }
      store.bindMemberIdentity(id, owner, 'slack', 'U0OWNER');
      expect(await notes.opsPush.waiting(owner, 'Waiting', 'Card details')).toBe(true);
      expect(posts).toEqual([{ channel: 'fixture-dm', text: 'Waiting\n\nCard details\n\nConfirm it in Hatchabot: https://box.example.org' }]);
      opening = gate();
      const spike = notes.tellUsageSpike(owner, store.getAgent(id)!, 'Private usage');
      await opening.reached;
      store.unbindMemberIdentity(id, owner, 'slack');
      opening.open();
      expect(await spike).toBe(false);
      expect(posts).toHaveLength(1);
    } finally { db.close(); }
  });

  it('a long headline and a long detail together still fit one Telegram message, the link kept', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const push = createOpsPush({ botToken: async () => 'BOTTOKEN', chatId: () => '99', appUrl: () => 'https://box.example.org', fetchImpl: stubFetch(calls), perHour: 1 });
    expect(await push.waiting('o1', 'H'.repeat(3600), 'D'.repeat(3600))).toBe(true);
    const text = String(calls[0]!.body.text);
    expect(text.length).toBeLessThanOrEqual(4096);
    expect(text.startsWith('H'.repeat(100))).toBe(true);
    expect(text).toContain('D…'); // the detail is cut, not dropped
    expect(text).toContain('the last of these for this hour'); // perHour 1: this one is the last
    expect(text.endsWith('Confirm it in Hatchabot: https://box.example.org')).toBe(true);
    // A cut never splits a character in two.
    expect(pushText('🙂'.repeat(3000), undefined, ['tail']).match(/[\ud800-\udbff](?![\udc00-\udfff])/)).toBeNull();
  });

  it('says nothing when the manager has no bot, or the owner has no linked Telegram', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const noBot = createOpsPush({ botToken: async () => undefined, chatId: () => '99', fetchImpl: stubFetch(calls) });
    const noChat = createOpsPush({ botToken: async () => 'T', chatId: () => undefined, fetchImpl: stubFetch(calls) });
    expect(await noBot.waiting('o1', 'x')).toBe(false);
    expect(await noChat.waiting('o1', 'x')).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('checks the caller claim after asynchronous Telegram credentials are ready', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    let current = true;
    const push = createOpsPush({ botToken: async () => { current = false; return 'fixture-bot'; }, chatId: () => 'fixture-chat', fetchImpl: stubFetch(calls) });
    expect(await push.waiting('owner', 'Private task name', undefined, { beforeSend: () => current })).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('passes a deferred claim to Discord so its credential lookup can recheck it before sending', async () => {
    const sent: string[] = [];
    let current = true;
    const push = createOpsPush({ botToken: async () => undefined, chatId: () => undefined,
      sendDiscord: async (_owner, text, beforeSend) => {
        await Promise.resolve(); current = false;
        if (beforeSend && !beforeSend()) return false;
        sent.push(text); return true;
      },
    });
    expect(await push.waiting('owner', 'Private task name', undefined, { beforeSend: () => current })).toBe(false);
    expect(sent).toEqual([]);
  });

  it('a push called off at its last check gives its slot of the hour back, on Telegram and on Discord (HB-0938)', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const push = createOpsPush({ botToken: async () => 'fixture-bot', chatId: () => 'fixture-chat', fetchImpl: stubFetch(calls) });
    for (let i = 0; i < 6; i++) expect(await push.waiting('owner', `Called off ${i}`, undefined, { beforeSend: () => false })).toBe(false);
    expect(calls).toHaveLength(0);
    // The hour's six are all still there.
    for (let i = 0; i < 6; i++) expect(await push.waiting('owner', `Real ${i}`)).toBe(true);
    expect(calls).toHaveLength(6);
    expect(String(calls[5]!.body.text)).toContain('last of these for this hour');
    expect(await push.waiting('owner', 'One too many')).toBe(false);

    const dms: string[] = [];
    const viaDiscord = createOpsPush({ botToken: async () => undefined, chatId: () => undefined, perHour: 1,
      sendDiscord: async (_owner, text, beforeSend) => { if (beforeSend && !beforeSend()) return false; dms.push(text); return true; },
    });
    expect(await viaDiscord.waiting('owner', 'Called off', undefined, { beforeSend: () => false })).toBe(false);
    expect(await viaDiscord.waiting('owner', 'Real')).toBe(true);
    expect(dms).toHaveLength(1);
  });

  it('gives back its own slot, not a later push\'s, so the hour still ends when it should (HB-0938 review)', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-03-02T09:00:00Z') });
    try {
      const dms: string[] = [];
      let release = () => {};
      const held = new Promise<void>((r) => { release = r; });
      const push = createOpsPush({ botToken: async () => undefined, chatId: () => undefined, perHour: 2,
        sendDiscord: async (_owner, text, beforeSend) => {
          // The first waits on its token while the next is sent.
          if (text.includes('Called off')) await held;
          if (beforeSend && !beforeSend()) return false;
          dms.push(text); return true;
        },
      });
      const first = push.waiting('owner', 'Called off', undefined, { beforeSend: () => false });
      vi.setSystemTime(new Date('2026-03-02T09:30:00Z'));
      expect(await push.waiting('owner', 'Real at half past')).toBe(true);
      release();
      expect(await first).toBe(false);
      // An hour after the first, before an hour after the second: the second's slot is still taken.
      vi.setSystemTime(new Date('2026-03-02T10:15:00Z'));
      expect(await push.waiting('owner', 'Real at quarter past')).toBe(true);
      expect(dms.at(-1)).toContain('last of these for this hour');
      expect(await push.waiting('owner', 'One too many')).toBe(false);
      expect(dms).toHaveLength(2);
    } finally { vi.useRealTimers(); }
  });

  it('a refused or failed send is logged, never thrown', async () => {
    const events: Array<[string, Record<string, unknown>]> = [];
    const refused = createOpsPush({
      botToken: async () => 'T', chatId: () => '9',
      fetchImpl: stubFetch([], false), log: (e, d) => events.push([e, d]),
    });
    expect(await refused.waiting('o1', 'x')).toBe(false);
    expect(events[0]).toEqual(['ops.push', { ok: false, error: 'Unauthorized' }]);

    const threw = createOpsPush({
      botToken: async () => 'T', chatId: () => '9',
      fetchImpl: (async () => { throw new Error('offline'); }) as unknown as typeof fetch,
      log: (e, d) => events.push([e, d]),
    });
    await expect(threw.waiting('o1', 'x')).resolves.toBe(false);
  });
});

describe('a dead pool bot stops being renamed', () => {
  it('knows which Telegram failures no retry can fix', async () => {
    const { permanentTelegramFailure } = await import('../src/channels/telegramPool.js');
    expect(permanentTelegramFailure('Unauthorized')).toBe(true);
    expect(permanentTelegramFailure('Forbidden: bot was deleted')).toBe(true);
    expect(permanentTelegramFailure('Too Many Requests: retry after 3600')).toBe(false);
    expect(permanentTelegramFailure('fetch failed')).toBe(false);
    expect(permanentTelegramFailure(undefined)).toBe(false);
  });
});

describe('announcing a join request once', () => {
  it('is news the first time, silent the second, and news again after it went away', async () => {
    const { unannounced } = await import('../src/ops/push.js');
    const seen = new Set<string>();
    expect(unannounced(seen, ['a1:AB', 'a2:CD'])).toEqual(['a1:AB', 'a2:CD']);
    expect(unannounced(seen, ['a1:AB', 'a2:CD'])).toEqual([]);
    // a2's request was answered; a3 knocks.
    expect(unannounced(seen, ['a1:AB', 'a3:EF'])).toEqual(['a3:EF']);
    expect(seen.has('a2:CD')).toBe(false); // forgotten, so it cannot grow forever
    // The same person knocks again after being turned away.
    expect(unannounced(seen, ['a1:AB', 'a3:EF', 'a2:CD'])).toEqual(['a2:CD']);
  });
});

describe('a push budget, and Discord when Telegram cannot carry it (2026-09-25)', () => {
  it('six an hour per owner: the sixth says so, the seventh is dropped, the hour turning frees it', () => {
    let t = 0;
    const b = new PushBudget(3, () => t);
    expect([b.take('o'), b.take('o'), b.take('o'), b.take('o')]).toEqual(['send', 'send', 'last', 'drop']);
    expect(b.take('other')).toBe('send'); // per owner
    t = 3_600_001;
    expect(b.take('o')).toBe('send');
  });
  it('the push itself honours it, and falls back to a Discord DM when the manager has no Telegram', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const push = createOpsPush({ botToken: async () => 'T', chatId: () => '99', fetchImpl: stubFetch(calls), perHour: 2 });
    expect(await push.waiting('o1', 'one')).toBe(true);
    expect(await push.waiting('o1', 'two')).toBe(true);
    expect(String(calls[1]!.body.text)).toContain('last of these for this hour');
    expect(await push.waiting('o1', 'three')).toBe(false);
    expect(calls).toHaveLength(2);
    const dms: string[] = [];
    const viaDiscord = createOpsPush({ botToken: async () => undefined, chatId: () => undefined, sendDiscord: async (_o, text) => { dms.push(text); return true; }, fetchImpl: stubFetch(calls) });
    expect(await viaDiscord.waiting('o2', 'Someone wants to talk to "Recipe".', 'Let them in under Waiting for you.')).toBe(true);
    expect(dms[0]).toContain('Recipe'); expect(dms[0]).toContain('Confirm it in the Hatchabot app.');
    expect(calls).toHaveLength(2); // Telegram untouched
    const nothing = createOpsPush({ botToken: async () => undefined, chatId: () => undefined, fetchImpl: stubFetch(calls) });
    expect(await nothing.waiting('o3', 'x')).toBe(false);
  });
  it('a definitive refusal tries the next verified route within the same hourly reservation', async () => {
    const calls: Parameters<typeof stubFetch>[0] = [];
    const discord = vi.fn(async () => false), slack = vi.fn(async () => true);
    const push = createOpsPush({ botToken: async () => 'fixture', chatId: () => '99', fetchImpl: stubFetch(calls, false),
      sendDiscord: discord, discordLinked: () => true, sendSlack: slack, slackLinked: () => true, perHour: 2 });
    expect(await push.waiting('owner', 'First')).toBe(true);
    discord.mockResolvedValueOnce(true);
    expect(await push.waiting('owner', 'Second')).toBe(true);
    expect(await push.waiting('owner', 'Third')).toBe(false);
    expect(calls.map(c => c.body.text)).toEqual([expect.stringContaining('First'), expect.stringContaining('last of these')]);
    expect(discord).toHaveBeenCalledTimes(2);
    expect(slack.mock.calls).toEqual([['owner', expect.stringContaining('First'), undefined]]);
  });

  it('an owner with nowhere to push to is not charged: once linked, the full hour is still theirs (HB-0037)', async () => {
    let linked = false;
    const dms: string[] = [];
    const push = createOpsPush({
      botToken: async () => undefined, chatId: () => undefined, perHour: 2,
      sendDiscord: async (_o, text) => { if (!linked) return false; dms.push(text); return true; },
      discordLinked: () => linked,
    });
    for (let i = 0; i < 5; i++) expect(await push.waiting('o1', `knock ${i}`)).toBe(false);
    linked = true;
    expect(await push.waiting('o1', 'one')).toBe(true);
    expect(await push.waiting('o1', 'two')).toBe(true);
    expect(dms[0]).not.toContain('last of these'); // the first of two, not "the last"
    expect(dms[1]).toContain('last of these for this hour');
  });
});


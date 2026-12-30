import { describe, expect, it } from 'vitest';
import { testWorld } from './helpers/testWorld.js';
import { hashPassword } from '../src/api/signIn/accountsAuth.js';
import { registerInstallSignIn } from '../src/api/routes.js';
import { _resetLoginThrottle } from '../src/api/signIn/auth.js';

/**
 * "Forgot password?" over Telegram. A reset link goes only to a Telegram id
 * already proven to be the person's, through a bot that has talked to them;
 * and the route answers identically whatever it finds, so it cannot be used to
 * learn who has an account.
 */
async function world(opts: { withAuth?: boolean } = {}) {
  const { store, f, register } = testWorld({ secrets: { put: async () => {}, get: async () => '123:bot-token', delete: async () => {} } });
  const sent: Array<{ chat: string; text: string }> = [];
  const { hash, salt } = await hashPassword('the-old-password');
  store.insertLocalAccount({ id: 'acct-robin', username: 'robin', pwHash: hash, pwSalt: salt, hostOwner: true, disabled: false, createdAt: 'now' } as never);
  store.insertLocalAccount({ id: 'acct-nobot', username: 'sam', pwHash: hash, pwSalt: salt, hostOwner: false, disabled: false, createdAt: 'now' } as never);
  store.insertHost({ id: 'h1', ownerId: 'acct-robin', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
  store.insertAIProfile({ id: 'p1', ownerId: 'acct-robin', name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'm', secretRef: 'ai/p1', createdAt: 'now' } as never);
  store.insertAgent({
    id: 'a1', ownerId: 'acct-robin', name: 'Hatchabot', slug: 'hatchabot', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1',
    persona: '', sharedMemory: false, ops: true, createdAt: 'now', updatedAt: 'now',
  } as never);
  store.insertChannel({ id: 'c1', agentId: 'a1', kind: 'telegram', accountId: 'managerbot', secretRef: 'chan/a1', deepLink: 'x', createdAt: 'now' } as never);
  store.insertMembership({ id: 'm0', agentId: 'a1', userId: 'acct-robin', role: 'owner', status: 'active' } as never);
  store.bindMembershipChannelUser('a1', 'acct-robin', '424242');
  // The real server's order: the sign-in layer (claim, login) then the routes.
  const signIn = opts.withAuth ? await registerInstallSignIn(f, { secret: Buffer.alloc(32, 7), mode: 'accounts', store }) : undefined;
  await register({
    ...signIn,
    channel: { pool: { availableCount: () => 0 }, release: async () => {} } as never,
    authMode: 'accounts',
    oauthFetch: (async (_url: string, init: { body: string }) => {
      const b = JSON.parse(init.body); sent.push({ chat: String(b.chat_id), text: b.text });
      return new Response(JSON.stringify({ ok: true }));
    }) as never,
  });
  const recover = (username: string) => f.inject({ method: 'POST', url: '/v1/local-accounts/recover', payload: { username } });
  return { store, sent, recover, f };
}

describe('forgot password, over Telegram', () => {
  it('sends a one-time link to the proven Telegram id, through a bot that knows them', async () => {
    const w = await world();
    const r = await w.recover('robin');
    expect(r.json()).toEqual({ ok: true });
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]!.chat).toBe('424242');
    expect(w.sent[0]!.text).toMatch(/\/\?claim=[A-Za-z0-9_-]{20,}/);
    expect(w.sent[0]!.text).toMatch(/15 minutes/);
    // A stranger's Host header never becomes the link (use-case audit, 2026-09-27).
    const w2 = await world();
    const evil = await w2.f.inject({ method: 'POST', url: '/v1/local-accounts/recover', headers: { host: 'evil.example' }, payload: { username: 'robin' } });
    expect(evil.statusCode).toBe(200);
    expect(w2.sent).toHaveLength(1);
    expect(w2.sent[0]!.text).not.toContain('evil.example');
    expect(w2.sent[0]!.text).toMatch(/^\/\?claim=[A-Za-z0-9_-]{20,}$/m);
    // The old password is untouched until the link is used.
    expect(w.store.localAccountByUsername('robin')!.pwHash).not.toBe('');
  }, 10_000);

  it('answers identically for a stranger, an account with no Telegram, and a real one — and sends nothing', async () => {
    const w = await world();
    const unknown = await w.recover('nobody-at-all');
    const noTelegram = await w.recover('sam');
    expect(unknown.statusCode).toBe(200);
    expect(noTelegram.statusCode).toBe(200);
    expect(unknown.body).toBe(noTelegram.body);
    expect(w.sent).toHaveLength(0);
  }, 10_000);

  it('a name that is not text is answered like a stranger\'s (HB-2182)', async () => {
    const w = await world();
    for (const username of [5, { toString: 1, valueOf: 1 }]) {
      const asked = await w.f.inject({ method: 'POST', url: '/v1/local-accounts/recover', payload: { username } });
      expect(asked.statusCode, asked.body).toBe(200);
      expect(asked.json()).toEqual({ ok: true });
    }
    expect(w.sent).toHaveLength(0);
  }, 10_000);

  it('a username can ask at most once every few minutes', async () => {
    const w = await world();
    await w.recover('robin');
    await w.recover('robin');
    await w.recover('ROBIN');
    expect(w.sent).toHaveLength(1);
  }, 15_000);
});


describe('forgot password, over Telegram — following the link (2026-09-23)', () => {
  it('signed out: ask, open the link, choose a password; the old one dies and the link is spent', async () => {
    _resetLoginThrottle();
    const w = await world({ withAuth: true });
    const signIn = (password: string) => w.f.inject({ method: 'POST', url: '/v1/login', payload: { username: 'robin', password } });

    // Asked with no session at all.
    expect((await w.recover('robin')).statusCode).toBe(200);
    const code = /\?claim=([A-Za-z0-9_-]+)/.exec(w.sent[0]!.text)![1]!;

    // The old password still works until the link is used.
    expect((await signIn('the-old-password')).statusCode).toBe(200);

    // Opening the link reads as a reset for this person, not an invitation.
    const peek = await w.f.inject({ method: 'GET', url: `/v1/local-accounts/claim?code=${code}` });
    expect(peek.statusCode).toBe(200);
    expect(peek.json()).toMatchObject({ username: 'robin', reset: true });

    const claim = await w.f.inject({ method: 'POST', url: '/v1/local-accounts/claim', payload: { code, password: 'the-new-password' } });
    expect(claim.statusCode).toBe(200);
    expect(claim.cookies.some((c) => c.name === 'hatchabot_session')).toBe(true); // signed in by it

    _resetLoginThrottle();
    expect((await signIn('the-old-password')).statusCode).toBe(401);
    expect((await signIn('the-new-password')).statusCode).toBe(200);

    // Spent: the same link cannot set a password again.
    const again = await w.f.inject({ method: 'POST', url: '/v1/local-accounts/claim', payload: { code, password: 'a-third-password' } });
    expect(again.statusCode).toBeGreaterThanOrEqual(400);
    _resetLoginThrottle();
    expect((await signIn('the-new-password')).statusCode).toBe(200);
  }, 20_000);
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { offline, testWorld } from './helpers/testWorld.js';
import { _resetLoginThrottle } from '../src/api/signIn/auth.js';
import { installErrorHandler } from '../src/api/errorHandler.js';
import { InvalidBotTokenError, TelegramUnavailableError } from '../src/channels/telegramManual.js';

/**
 * The review of the HB-0552 fix: a token check that Telegram did not answer
 * still counted as a wrong token in the login throttle when adding a bot to
 * the pool, and the routes that let the error through answered 500. Now:
 * 503, "try again", and no strike against the person.
 */

const OWNER = 'o';
const H = { 'x-hatchabot-owner': OWNER };
const TOKEN = '123456:made-up-token-for-the-test';
async function box(submitToken: () => Promise<{ username: string }>) {
  const { store, channel, f, register } = testWorld();
  const oauthFetch = vi.fn<typeof fetch>(offline);
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'm', secretRef: 'ai/p1', createdAt: 'now' } as never);
  installErrorHandler(f);
  await register({ channel: { ...channel, submitToken } as never, oauthFetch });
  const agent = (id: string, extra: Record<string, unknown> = {}) => store.insertAgent({
    id, ownerId: OWNER, name: id, slug: id, state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', runtimeRef: `docker://${id}`,
    persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now', ...extra,
  } as never);
  return { store, f, agent, oauthFetch };
}

const outage = () => { throw new TelegramUnavailableError('made-up outage'); };
const proxyPage = async () =>
  new Response('<html>502 Bad Gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } });

beforeEach(() => _resetLoginThrottle());
afterEach(() => _resetLoginThrottle());

describe('Telegram not answering a token check: 503 and try again, no strike', () => {
  it('adding a bot to the pool', async () => {
    const { f, oauthFetch } = await box(async () => outage());
    oauthFetch.mockImplementation(proxyPage);
    for (let i = 0; i < 12; i++) {
      const r = await f.inject({ method: 'POST', url: '/v1/pool', headers: H, payload: { token: TOKEN } });
      expect(r.statusCode).toBe(503);
      expect(r.json().error).toMatch(/Try again/);
    }
  });

  it('pasting a token for an agent waiting for one, checked here or by the channel', async () => {
    const submitToken = vi.fn(async () => outage());
    const { store, f, agent, oauthFetch } = await box(submitToken);
    agent('park', { state: 'PROVISIONING', runtimeRef: undefined });
    store.setAgentPendingAction('park', { type: 'bot_token' } as never);
    oauthFetch.mockImplementation(proxyPage);
    const first = await f.inject({ method: 'POST', url: '/v1/agents/park/channel-token', headers: H, payload: { token: TOKEN } });
    expect(first.statusCode).toBe(503);
    expect(first.json().error).toMatch(/Try again/);
    expect(submitToken).not.toHaveBeenCalled();
    // The route's own check passes; the channel's check is the one Telegram misses.
    oauthFetch.mockImplementation(async () => new Response(JSON.stringify({ ok: true, result: { username: 'made_up_bot' } })));
    const second = await f.inject({ method: 'POST', url: '/v1/agents/park/channel-token', headers: H, payload: { token: TOKEN } });
    expect(second.statusCode).toBe(503);
    expect(second.json().error).toMatch(/Try again/);
    expect(submitToken).toHaveBeenCalledTimes(1);
    expect(submitToken).toHaveBeenCalledWith('park', TOKEN, 'made_up_bot');
  });

  it('adding a bot to a web-only agent', async () => {
    const { f, agent, oauthFetch } = await box(async () => outage());
    agent('lunch', { state: 'RUNNING' });
    oauthFetch.mockImplementation(proxyPage); // the route's own check, before the token is held (twelfth review of fix/r3-cli)
    for (let i = 0; i < 12; i++) {
      const r = await f.inject({ method: 'POST', url: '/v1/agents/lunch/telegram', headers: H, payload: { token: TOKEN } });
      expect(r.statusCode).toBe(503);
      expect(r.json().error).toMatch(/Try again/);
    }
  });

  // The third review: the pool route sent the internal text ("Invalid Telegram bot token: …").
  it('a wrong token added to the pool gets the same words as everywhere else', async () => {
    const { f, oauthFetch } = await box(async () => outage());
    oauthFetch.mockImplementation(async () =>
      new Response(JSON.stringify({ ok: false, error_code: 401, description: 'Unauthorized' }), { status: 401, headers: { 'content-type': 'application/json' } }));
    const r = await f.inject({ method: 'POST', url: '/v1/pool', headers: H, payload: { token: TOKEN } });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe(new InvalidBotTokenError('made up').userMessage);
  });
});

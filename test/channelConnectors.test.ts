import { SLACK_BOT_TOKEN as BOT, SLACK_APP_TOKEN as APP, DISCORD_BOT_TOKEN as DTOKEN } from './support/fixtures.js';
import { describe, expect, it, vi } from 'vitest';
import { slackAppIdFromAppToken, slackConnector } from '../src/channels/slack.js';
import { DISCORD_BOT_PERMISSIONS, discordConnector } from '../src/channels/discord.js';
import { ConnectorError } from '../src/channels/connector.js';

/** The real connectors against canned platform replies. No network. */
vi.mock(import('../src/channels/credentialPatterns.js'), async () => ({
  credentialPatterns: (await import('./support/fixtures.js')).fixtureCredentialPatterns,
}));

type Route = (url: string, init?: RequestInit) => { status?: number; body: unknown; headers?: Record<string, string> };
function fakeFetch(route: Route) {
  const calls: Array<{ url: string; auth?: string }> = [];
  const f = async (url: string, init?: RequestInit) => {
    calls.push({ url, auth: (init?.headers as Record<string, string> | undefined)?.Authorization });
    const r = route(url, init);
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200, headers: r.headers });
  };
  return { f, calls };
}

const slackOk: Route = (url) => {
  if (url.endsWith('/auth.test')) return { body: { ok: true, team: 'Example Household', team_id: 'T01', user: 'budget_tracker', user_id: 'U0BOT', bot_id: 'B01' }, headers: { 'x-oauth-scopes': 'chat:write,im:history,im:read,im:write,app_mentions:read,users:read' } };
  if (url.includes('/bots.info')) return { body: { ok: true, bot: { app_id: 'A0APPID123' } } };
  if (url.endsWith('/apps.connections.open')) return { body: { ok: true, url: 'wss://x' } };
  return { status: 404, body: {} };
};

async function refusal(p: Promise<unknown>): Promise<string> {
  try { await p; } catch (e) { expect(e).toBeInstanceOf(ConnectorError); return (e as ConnectorError).userMessage; }
  throw new Error('expected a refusal');
}

describe('Slack', () => {
  it('reads the app id from an app-level token', () => {
    expect(slackAppIdFromAppToken(APP)).toBe('A0APPID123');
    expect(slackAppIdFromAppToken('made-up-app-garbage')).toBeUndefined();
  });

  it('accepts a matching pair and says where it lives', async () => {
    const { f, calls } = fakeFetch(slackOk);
    const v = await slackConnector(f as never).verify({ botToken: BOT, appToken: APP });
    expect(v).toMatchObject({ accountId: 'U0BOT', displayName: '@budget_tracker in Example Household', warnings: [] });
    expect(v.deepLink).toBe('https://slack.com/app_redirect?app=A0APPID123&team=T01');
    expect(calls.find((c) => c.url.endsWith('/apps.connections.open'))?.auth).toBe(`Bearer ${APP}`);
    expect(calls.every((c) => new URL(c.url).hostname === 'slack.com')).toBe(true);
  });

  it('catches tokens pasted into the wrong boxes before calling Slack', async () => {
    const { f, calls } = fakeFetch(slackOk);
    const msg = await refusal(slackConnector(f as never).verify({ botToken: APP, appToken: BOT }));
    expect(msg).toMatch(/bot token/i);
    expect(calls).toHaveLength(0);
  });

  it('refuses a malformed app token even when its app ID is readable and its bot token is valid', async () => {
    const { f, calls } = fakeFetch(slackOk);
    const appToken = APP + '!';
    expect(slackAppIdFromAppToken(appToken)).toBe('A0APPID123');
    const message = await refusal(slackConnector(f as never).verify({ botToken: BOT, appToken }));
    expect(message).toMatch(/app-level token/i);
    expect(calls).toHaveLength(0);
  });

  it('refuses tokens from two different apps', async () => {
    const { f } = fakeFetch((u, i) => (u.includes('/bots.info') ? { body: { ok: true, bot: { app_id: 'A0OTHER' } } } : slackOk(u, i)));
    expect(await refusal(slackConnector(f as never).verify({ botToken: BOT, appToken: APP }))).toMatch(/different Slack apps/);
  });

  it('explains an app-level token without connections:write', async () => {
    const { f } = fakeFetch((u, i) => (u.endsWith('/apps.connections.open') ? { body: { ok: false, error: 'missing_scope' } } : slackOk(u, i)));
    expect(await refusal(slackConnector(f as never).verify({ botToken: BOT, appToken: APP }))).toMatch(/connections:write/);
  });

  it('warns about missing DM scopes but still connects', async () => {
    const { f } = fakeFetch((u, i) => (u.endsWith('/auth.test') ? { ...slackOk(u, i), headers: { 'x-oauth-scopes': 'chat:write' } } : slackOk(u, i)));
    const v = await slackConnector(f as never).verify({ botToken: BOT, appToken: APP });
    expect(v.warnings[0]).toMatch(/im:history/);
  });

  it('never repeats a token in an error', async () => {
    const { f } = fakeFetch(() => ({ body: { ok: false, error: 'invalid_auth' } }));
    const msg = await refusal(slackConnector(f as never).verify({ botToken: BOT, appToken: APP }));
    expect(msg).not.toContain(BOT.slice(5, 20));
  });

  it('turns a network failure into plain words', async () => {
    const f = async () => { throw new TypeError('fetch failed'); };
    expect(await refusal(slackConnector(f as never).verify({ botToken: BOT, appToken: APP }))).toMatch(/Couldn't reach Slack/);
  });

  /** Slack not answering: a limit, an outage, its outage words, a page not its own (made up). */
  const html = (status: number) => () => new Response('<html>made-up proxy page</html>', { status, headers: { 'content-type': 'text/html' } });
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => () => new Response(JSON.stringify(body), { status, headers });
  const answers: Array<[string, () => Response, RegExp]> = [
    ['429 ratelimited', json({ ok: false, error: 'ratelimited' }, 429, { 'retry-after': '30' }), /too many requests/],
    ['503 with no JSON', html(503), /HTTP 503/],
    ['200 with no JSON', html(200), /HTTP 200/],
    ['500 fatal_error', json({ ok: false, error: 'fatal_error' }, 500), /HTTP 500/],
    ['200 service_unavailable', json({ ok: false, error: 'service_unavailable' }), /service_unavailable/],
    ['200 request_timeout', json({ ok: false, error: 'request_timeout' }), /request_timeout/],
  ];

  // HB-1262: only Slack's own "no" (ok:false with its error) is a refused token. A rate limit,
  // a 5xx, Slack's own outage words or a page that is not Slack's JSON says nothing of the
  // token: busy, as Discord's and Telegram's checks read theirs, so it is not counted.
  it('a rate limit, an outage or a page that is not Slack\'s is busy, not a refused token, for either token', async () => {
    for (const [what, answer, said] of answers) {
      for (const method of ['/auth.test', '/apps.connections.open']) {
        const ok = fakeFetch(slackOk).f;
        const f = async (url: string, init?: RequestInit) => (url.endsWith(method) ? answer() : ok(url, init));
        const err = await slackConnector(f as never).verify({ botToken: BOT, appToken: APP }).then(() => undefined, (e: unknown) => e);
        expect(err, `${what} at ${method}`).toBeInstanceOf(ConnectorError);
        expect((err as ConnectorError).busy, `${what} at ${method}`).toBe(true);
        expect((err as ConnectorError).userMessage, `${what} at ${method}`).toMatch(said);
        expect((err as ConnectorError).userMessage, `${what} at ${method}`).toMatch(/^Slack did not answer properly just now \(.+\), so the (bot|app-level) token was not checked\. Try again in a minute\.$/);
        expect((err as ConnectorError).userMessage).not.toMatch(/refused/);
      }
    }
    // Slack's own "no" is still a refused token, and counted.
    for (const [method, error] of [['/auth.test', 'invalid_auth'], ['/auth.test', 'made_up_error'], ['/apps.connections.open', 'invalid_auth'], ['/apps.connections.open', 'made_up_error']] as const) {
      const { f } = fakeFetch((u, i) => (u.endsWith(method) ? { body: { ok: false, error } } : slackOk(u, i)));
      const err = await slackConnector(f as never).verify({ botToken: BOT, appToken: APP }).then(() => undefined, (e: unknown) => e) as ConnectorError;
      expect(err.busy, `${error} at ${method}`).toBe(false);
      expect(err.userMessage, `${error} at ${method}`).toMatch(/refused/);
    }
  });

  it('the bot lookup limited or down is said as Slack not answering, not as a missing users:read (HB-1420)', async () => {
    for (const [what, answer, said] of answers) {
      const ok = fakeFetch(slackOk).f;
      const f = async (url: string, init?: RequestInit) => (url.includes('/bots.info') ? answer() : ok(url, init));
      const v = await slackConnector(f as never).verify({ botToken: BOT, appToken: APP });
      expect(v.warnings, what).toHaveLength(1);
      expect(v.warnings[0], what).toMatch(/^Slack did not answer which app the bot token belongs to just now \(.+\), so Hatchabot could not check both tokens are from the same app\. Re-check in a minute, or make sure they are\.$/);
      expect(v.warnings[0], what).toMatch(said);
      expect(v.warnings[0], what).not.toMatch(/users:read/);
    }
    // Slack's own answer that it will not say (the scope is missing) still names users:read.
    {
      const { f } = fakeFetch((u, i) => (u.includes('/bots.info') ? { body: { ok: false, error: 'missing_scope', needed: 'users:read' } } : slackOk(u, i)));
      const v = await slackConnector(f as never).verify({ botToken: BOT, appToken: APP });
      expect(v.warnings).toEqual([expect.stringMatching(/lacks users:read/)]);
    }
  });
});

describe('Discord', () => {
  const ok: Route = (url) => {
    if (url.endsWith('/users/@me')) return { body: { id: '999000999000999000', username: 'soccer', bot: true } };
    if (url.endsWith('/applications/@me')) return { body: { id: '123456789012345678', name: 'Budget Tracker', flags: 1 << 19 } };
    if (url.includes('/users/@me/guilds')) return { body: [{ id: '42', name: 'Rivergate FC' }] };
    return { status: 404, body: {} };
  };

  it('accepts a bot token and gives both links', async () => {
    const { f, calls } = fakeFetch(ok);
    const v = await discordConnector(f as never).verify({ token: DTOKEN });
    expect(v).toMatchObject({ accountId: '123456789012345678', displayName: '@soccer in Rivergate FC', warnings: [] });
    expect(v.deepLink).toBe('https://discord.com/users/999000999000999000');
    expect(v.addToServerUrl).toContain(`permissions=${DISCORD_BOT_PERMISSIONS}`);
    expect(calls[0]!.auth).toBe(`Bot ${DTOKEN}`);
  });

  it('warns when Message Content is off or the bot is in no server', async () => {
    const { f } = fakeFetch((u, i) => {
      if (u.endsWith('/applications/@me')) return { body: { id: '1', flags: 0 } };
      if (u.includes('/users/@me/guilds')) return { body: [] };
      return ok(u, i);
    });
    const v = await discordConnector(f as never).verify({ token: DTOKEN });
    expect(v.warnings).toHaveLength(2);
    expect(v.warnings[0]).toMatch(/Message Content Intent/);
  });

  it('refuses a rejected token in plain words', async () => {
    const { f } = fakeFetch(() => ({ status: 401, body: { message: '401: Unauthorized' } }));
    expect(await refusal(discordConnector(f as never).verify({ token: DTOKEN }))).toMatch(/Reset Token/);
  });

  it('the permission set is the documented minimum', () => {
    expect(DISCORD_BOT_PERMISSIONS).toBe('274878024768');
  });
});

describe('Slack: the channels it is in, and a DM from the host (2026-09-25)', () => {
  it('verify lists the channels the app is in; a workspace that refuses the listing simply lists none', async () => {
    const withChans: Route = (u, i) => (u.includes('/users.conversations') ? { body: { ok: true, channels: [{ id: 'C0GENERAL', name: 'general' }, { id: 'G0PRIV', name: 'family' }] } } : slackOk(u, i));
    const v = await slackConnector(fakeFetch(withChans).f as never).verify({ botToken: BOT, appToken: APP });
    expect(v.settings.servers).toEqual([{ id: 'C0GENERAL', name: 'general' }, { id: 'G0PRIV', name: 'family' }]);
    expect(v.settings.checkedAt).toBeTruthy();
    // A refused listing is "unknown" (the channels it had are kept), not "none";
    // an app without channels:read lists none (night review, 2026-09-28).
    const unknown = await slackConnector(fakeFetch(slackOk).f as never).verify({ botToken: BOT, appToken: APP });
    expect(unknown.settings.servers).toBeUndefined();
    const noScope: Route = (u, i) => (u.includes('/users.conversations') ? { body: { ok: false, error: 'missing_scope' } } : slackOk(u, i));
    const none = await slackConnector(fakeFetch(noScope).f as never).verify({ botToken: BOT, appToken: APP });
    expect(none.settings.servers).toEqual([]);
  });

  it('a Discord server listing that fails keeps the old list instead of emptying it; a busy Discord is not a refused token', async () => {
    const rateLimited: Route = (u) => {
      if (u.endsWith('/users/@me')) return { body: { id: '999000999000999000', username: 'soccer', bot: true } };
      if (u.endsWith('/applications/@me')) return { body: { id: '123456789012345678', name: 'Budget Tracker', flags: 1 << 19 } };
      if (u.includes('/users/@me/guilds')) return { status: 429, body: { message: 'You are being rate limited.', retry_after: 2 } };
      return { status: 404, body: {} };
    };
    const v = await discordConnector(fakeFetch(rateLimited).f as never).verify({ token: DTOKEN });
    expect(v.settings.servers).toBeUndefined();
    expect(v.warnings.join(' ')).not.toMatch(/not in any server/);
    const busy = discordConnector(fakeFetch(() => ({ status: 503, body: {} })).f as never).verify({ token: DTOKEN });
    await expect(busy).rejects.toMatchObject({ busy: true });
  });
  it('dm opens the conversation with the bot token and posts; a refusal is false, never thrown', async () => {
    const posted: Array<{ url: string; body: any; auth?: string }> = [];
    const route: Route = (u, i) => {
      posted.push({ url: u, body: i?.body ? JSON.parse(String(i.body)) : undefined, auth: (i?.headers as Record<string, string>)?.Authorization });
      if (u.endsWith('/conversations.open')) return { body: { ok: true, channel: { id: 'D0DM' } } };
      if (u.endsWith('/chat.postMessage')) return { body: { ok: true } };
      return { body: { ok: false, error: 'unknown_method' } };
    };
    const conn = slackConnector(fakeFetch(route).f as never);
    const secret = conn.secretValue({ botToken: BOT, appToken: APP });
    expect(await conn.dm!(secret, 'U0MARIA', 'hello')).toBe(true);
    expect(posted[0]).toMatchObject({ url: 'https://slack.com/api/conversations.open', body: { users: 'U0MARIA' }, auth: `Bearer ${BOT}` });
    expect(posted[1]).toMatchObject({ url: 'https://slack.com/api/chat.postMessage', body: { channel: 'D0DM', text: 'hello' } });
    expect(await conn.dm!(secret, 'not-an-id', 'x')).toBe(false);
    const refusing = slackConnector(fakeFetch(() => ({ body: { ok: false, error: 'cannot_dm_bot' } })).f as never);
    expect(await refusing.dm!(secret, 'U0MARIA', 'x')).toBe(false);
  });
});

describe('Discord bot names (2026-09-25)', () => {
  it('a username Discord accepts, or none', async () => {
    const { discordUsernameFor } = await import('../src/channels/discord.js');
    expect(discordUsernameFor('To Do Agent')).toBe('To Do Agent');
    expect(discordUsernameFor('  Recipe @home #1: yes  ')).toBe('Recipe home 1 yes');
    expect(discordUsernameFor('x')).toBeUndefined();
    expect(discordUsernameFor('My Discord Helper')).toBeUndefined();
    expect(discordUsernameFor('everyone')).toBeUndefined();
    expect(discordUsernameFor('A'.repeat(40))).toHaveLength(32);
  });
  it('rename PATCHes the bot user; a rate limit and a refusal come back in words, never thrown', async () => {
    const { discordConnector } = await import('../src/channels/discord.js');
    const calls: Array<{ url: string; init: RequestInit }> = [];
    let answer: { status: number; body: unknown } = { status: 200, body: { username: 'To Do Agent', global_name: null } };
    const f = async (url: string, init?: RequestInit) => { calls.push({ url, init: init! }); return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { 'content-type': 'application/json' } }); };
    const conn = discordConnector(f as never);
    expect(await conn.rename!('tok-secret', 'To Do Agent')).toEqual({ ok: true, name: 'To Do Agent' });
    expect(calls[0]!.url).toBe('https://discord.com/api/v10/users/@me');
    expect(calls[0]!.init.method).toBe('PATCH');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ username: 'To Do Agent' });
    expect(String((calls[0]!.init.headers as Record<string, string>).Authorization)).toBe('Bot tok-secret');
    answer = { status: 429, body: { message: 'You are being rate limited.', retry_after: 1800 } };
    const limited = await conn.rename!('tok-secret', 'Recipe');
    expect(limited.ok).toBe(false); expect(limited.note).toContain('30 min');
    answer = { status: 400, body: { message: 'Invalid Form Body', errors: { username: { _errors: [{ message: 'Username cannot contain "discord"' }] } } } };
    const refused = await conn.rename!('tok-secret', 'Recipe');
    expect(refused.ok).toBe(false); expect(refused.note).toContain('cannot contain');
    expect(refused.note).not.toContain('tok-secret');
    expect((await conn.rename!('tok-secret', 'x')).note).toContain('2–32');
  });
});


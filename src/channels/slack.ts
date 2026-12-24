import { credentialPatterns } from './credentialPatterns.js';
import { callJson, cleanField, ConnectorError, type ChannelConnector, type ConnectorField, type FetchLike, type VerifiedChannel } from './connector.js';

/**
 * Slack in Socket Mode: the agent holds an outbound websocket, so nothing on
 * this machine has to be reachable from the internet. Needs two tokens from
 * one Slack app: the bot token (xoxb-) and an app-level token (xapp-) with
 * connections:write.
 */

const FIELDS: ConnectorField[] = [
  {
    key: 'botToken', label: 'Bot token', pattern: credentialPatterns.slackBot,
    help: 'It starts with xoxb- and is on the app\'s "OAuth & Permissions" page, after you install the app to your workspace.',
  },
  {
    key: 'appToken', label: 'App-level token', pattern: credentialPatterns.slackApp,
    help: 'It starts with xapp- and is made on the app\'s "Basic Information" page, under App-Level Tokens, with the connections:write scope.',
  },
];

/** Scopes without which DMs don't work. */
const NEEDED_SCOPES = ['chat:write', 'im:history', 'im:read', 'im:write', 'app_mentions:read'];

/** xapp-1-A0123ABCD-… → A0123ABCD */
export function slackAppIdFromAppToken(appToken: string): string | undefined {
  const m = credentialPatterns.slackAppId.exec(appToken);
  return m?.[1];
}

/** The app manifest the owner pastes into Slack: OpenClaw's minimal Socket Mode app, named for the agent. */
export function slackManifest(agentName: string): Record<string, unknown> {
  const name = (agentName.trim() || 'Hatchabot agent').slice(0, 35);
  return {
    display_information: { name, description: `${name}, a Hatchabot agent` },
    features: {
      bot_user: { display_name: name.slice(0, 80), always_online: true },
      app_home: { home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: false },
    },
    oauth_config: {
      scopes: {
        bot: [
          'app_mentions:read', 'channels:history', 'channels:read', 'chat:write', 'files:read', 'files:write',
          'groups:history', 'groups:read', 'im:history', 'im:read', 'im:write', 'mpim:history', 'mpim:read',
          'reactions:read', 'reactions:write', 'users:read',
        ],
      },
    },
    settings: {
      socket_mode_enabled: true,
      event_subscriptions: {
        bot_events: ['app_mention', 'message.channels', 'message.groups', 'message.im', 'message.mpim', 'reaction_added'],
      },
      org_deploy_enabled: false,
      token_rotation_enabled: false,
    },
  };
}

/** Slack's own words for an outage or a limit (its "error" field), which say nothing of the token. */
const SLACK_BUSY = new Set(['ratelimited', 'request_timeout', 'service_unavailable', 'fatal_error', 'internal_error']);

/**
 * Slack's own "no" to a token is an answer of its JSON with ok:false and the
 * error's name (Slack answers a refusal 200). A rate limit (429,
 * `ratelimited`), a 5xx, Slack's own outage words, or a page that is not
 * Slack's JSON (a proxy's) says nothing of the token: the token was not
 * checked, and it is busy, not counted against the token-check allowance, as
 * Discord's check reads its answers and Telegram's (HB-1038, HB-1260). It was
 * "Slack refused the bot token (503)", and counted (HB-1262).
 */
function slackUnanswered(r: { status: number; body: any }, which: 'bot' | 'app-level'): ConnectorError | undefined {
  const why = slackBusyWhy(r);
  return why ? new ConnectorError(`Slack did not answer properly just now (${why}), so the ${which} token was not checked. Try again in a minute.`, true) : undefined;
}

/** Why an answer is Slack not answering (a limit, an outage, a page not its own), in words; undefined for an answer of Slack's own. */
function slackBusyWhy(r: { status: number; body: any }): string | undefined {
  const error = typeof r.body?.error === 'string' ? r.body.error : undefined;
  if (!(r.status === 429 || r.status >= 500 || typeof r.body?.ok !== 'boolean' || (error && SLACK_BUSY.has(error)))) return undefined;
  return r.status === 429 || error === 'ratelimited' ? 'too many requests' : r.status >= 500 || !error ? `HTTP ${r.status}` : error;
}

export function slackConnector(f: FetchLike = fetch): ChannelConnector {
  const api = (method: string, token: string) =>
    callJson(f, 'Slack', `https://slack.com/api/${method}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    });

  return {
    kind: 'slack',
    label: 'Slack',
    fields: FIELDS,

    secretValue(creds) {
      return JSON.stringify({ botToken: cleanField(creds, FIELDS[0]!), appToken: cleanField(creds, FIELDS[1]!) });
    },
    credsFromSecret(secret) {
      try { const t = JSON.parse(secret) as { botToken?: string; appToken?: string }; return { botToken: String(t.botToken ?? ''), appToken: String(t.appToken ?? '') }; }
      catch { return {} as Record<string, string>; }
    },

    async verify(creds): Promise<VerifiedChannel> {
      const botToken = cleanField(creds, FIELDS[0]!);
      const appToken = cleanField(creds, FIELDS[1]!);
      const appId = slackAppIdFromAppToken(appToken);
      if (!appId) throw new ConnectorError('That app-level token is not in the form Slack issues (xapp-1-A…).');

      const auth = await api('auth.test', botToken);
      const authBusy = auth.body?.ok === true ? undefined : slackUnanswered(auth, 'bot');
      if (authBusy) throw authBusy;
      if (!auth.body?.ok) {
        const e = String(auth.body?.error ?? auth.status);
        if (e === 'invalid_auth' || e === 'not_authed' || e === 'token_revoked' || e === 'account_inactive') {
          throw new ConnectorError('Slack refused the bot token. Copy it again from "OAuth & Permissions" (reinstall the app if you changed its scopes).');
        }
        throw new ConnectorError(`Slack refused the bot token (${e}).`);
      }
      if (!auth.body.bot_id || !auth.body.user_id) {
        throw new ConnectorError('That token is not a bot token. Use the "Bot User OAuth Token" (xoxb-), not a user token.');
      }

      // The two tokens must belong to the same app, or the agent would listen
      // as one app and answer as another.
      const bot = await callJson(f, 'Slack', `https://slack.com/api/bots.info?bot=${encodeURIComponent(auth.body.bot_id)}`, {
        method: 'GET', headers: { Authorization: `Bearer ${botToken}` },
      });
      const botApp = bot.body?.bot?.app_id;
      if (botApp && botApp !== appId) {
        throw new ConnectorError('The two tokens are from different Slack apps. Take both from the same app.');
      }
      // Unanswered (no users:read), the check could not be made: said, not
      // silently passed (night review, 2026-09-28). A rate limit or an
      // outage is Slack not answering, not a scope the app lacks (HB-1420).
      const unchecked = !botApp;
      const lookupBusy = unchecked ? slackBusyWhy(bot) : undefined;

      const conn = await api('apps.connections.open', appToken);
      const connBusy = conn.body?.ok === true ? undefined : slackUnanswered(conn, 'app-level');
      if (connBusy) throw connBusy;
      if (!conn.body?.ok) {
        const e = String(conn.body?.error ?? conn.status);
        if (e === 'missing_scope') throw new ConnectorError('The app-level token needs the connections:write scope. Make a new one with that scope.');
        if (e === 'not_allowed_token_type') throw new ConnectorError('The second box needs the app-level token (xapp-), not the bot token.');
        if (e === 'invalid_auth') throw new ConnectorError('Slack refused the app-level token. Make a new one on "Basic Information" → App-Level Tokens.');
        throw new ConnectorError(`Slack refused the app-level token (${e}). Check that Socket Mode is turned on for the app.`);
      }

      const warnings: string[] = [];
      if (lookupBusy) warnings.push(`Slack did not answer which app the bot token belongs to just now (${lookupBusy}), so Hatchabot could not check both tokens are from the same app. Re-check in a minute, or make sure they are.`);
      else if (unchecked) warnings.push("Slack would not say which app the bot token belongs to (the app lacks users:read), so Hatchabot could not check both tokens are from the same app. Make sure they are.");
      const scopes = (auth.headers.get('x-oauth-scopes') ?? '').split(',').map((x) => x.trim()).filter(Boolean);
      if (scopes.length) {
        const missing = NEEDED_SCOPES.filter((sc) => !scopes.includes(sc));
        if (missing.length) warnings.push(`The app is missing ${missing.join(', ')}, so direct messages won't reach the agent. Add them under "OAuth & Permissions", then reinstall the app.`);
      }

      const team = String(auth.body.team ?? 'your workspace');
      const teamId = String(auth.body.team_id ?? '');
      const botName = String(auth.body.user ?? 'the bot');
      // The channels the app has been invited to: the rooms of "every
      // channel it is in", and the picker for one.
      // Every page (the cursor); a listing that fails is "unknown", never
      // "none", so a Re-check keeps the channels it had (night review).
      let servers: Array<{ id: string; name: string }> | undefined = [];
      let serversComplete = false;
      const interrupted = () => {
        if (servers?.length) warnings.push('The Slack room list is incomplete. Re-check when Slack is available.');
        else servers = undefined;
      };
      try {
        const pageLimit = 20;
        for (let cursor = '', page = 0; page < pageLimit; page++) {
          const chans = await callJson(f, 'Slack', `https://slack.com/api/users.conversations?types=public_channel%2Cprivate_channel&exclude_archived=true&limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, {
            method: 'GET', headers: { Authorization: `Bearer ${botToken}` },
          });
          if (!chans.body?.ok || !Array.isArray(chans.body.channels)) {
            if (chans.body?.error === 'missing_scope') {
              const needed = String(chans.body.needed ?? '').split(',').map(scope => scope.trim());
              const scopes = ['channels:read', 'groups:read'].filter(scope => needed.includes(scope));
              warnings.push(`The Slack room list is incomplete. Add ${scopes.join(' and ') || 'channels:read and groups:read'} under "OAuth & Permissions", then reinstall the app and Re-check.`);
            } else interrupted();
            break;
          }
          servers.push(...chans.body.channels.map((c: any) => ({ id: String(c.id), name: String(c.name ?? c.id) })));
          cursor = String(chans.body.response_metadata?.next_cursor ?? '');
          if (!cursor) { serversComplete = true; break; }
          if (page + 1 === pageLimit) {
            warnings.push(`The Slack room list is incomplete after ${pageLimit} pages. Any previously saved rooms have been kept.`);
            break;
          }
        }
      } catch { interrupted(); }
      return {
        accountId: String(auth.body.user_id),
        displayName: `@${botName} in ${team}`,
        deepLink: `https://slack.com/app_redirect?app=${encodeURIComponent(appId)}${teamId ? `&team=${encodeURIComponent(teamId)}` : ''}`,
        settings: { team, teamId, appId, botName, ...(servers ? { servers } : {}), checkedAt: new Date().toISOString() },
        serversComplete, warnings,
      };
    },

    // A DM is a conversation opened with the person (idempotent), then a
    // message in it. Needs im:write and chat:write, which the manifest asks
    // for. The farewells and moving notes Telegram members get.
    async dm(secret, userId, text, beforeSend) {
      if (!/^[UW][A-Z0-9]{2,31}$/.test(userId)) return false;
      const creds = this.credsFromSecret(secret);
      const botToken = creds.botToken ?? '';
      if (!botToken) return false;
      const json = (method: string, body: unknown) => callJson(f, 'Slack', `https://slack.com/api/${method}`, {
        method: 'POST', headers: { Authorization: `Bearer ${botToken}`, 'Content-Type': 'application/json; charset=utf-8' }, body: JSON.stringify(body),
      });
      let posting = false;
      try {
        const open = await json('conversations.open', { users: userId });
        const channel = open.body?.ok ? open.body?.channel?.id : undefined;
        if (!channel) return false;
        if (beforeSend && !beforeSend()) return false;
        posting = true;
        const msg = await json('chat.postMessage', { channel, text: text.slice(0, 4000) });
        if (beforeSend && typeof msg.body?.ok !== 'boolean') throw new Error('Slack did not confirm delivery.');
        return msg.body?.ok === true;
      } catch (err) {
        if (posting && beforeSend) throw err; // Receipt is unknown. Do not retry the note on another app.
        return false;
      }
    },
  };
}

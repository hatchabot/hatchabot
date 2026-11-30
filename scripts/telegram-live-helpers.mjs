/**
 * What the Telegram live test (scripts/telegram-scenarios.mjs) decides from
 * what a running agent said: no Docker, no network (test/telegramLiveHelpers.test.ts).
 */

const num = (v) => (Number.isFinite(v) ? Number(v) : typeof v === 'string' && Number.isFinite(Date.parse(v)) ? Date.parse(v) : 0);

/**
 * The telegram channel of `openclaw health --json`: the channel's own status
 * and its accounts'. Connected only when the channel says configured and
 * running and no account is left unconfigured: a route binding to a bot that
 * is gone leaves the channel "not configured" beside a current bot that works
 * (HB-1608), which is a fault.
 */
export function telegramHealth(health) {
  const ch = health?.channels?.telegram ?? (Array.isArray(health?.channels) ? health.channels.find((c) => c?.id === 'telegram' || c?.channel === 'telegram') : undefined);
  if (!ch || typeof ch !== 'object') return { connected: false, error: '', lastInboundAt: 0, lastOutboundAt: 0, detail: 'health names no telegram channel' };
  const accounts = Array.isArray(ch.accounts) ? ch.accounts : ch.accounts && typeof ch.accounts === 'object' ? Object.values(ch.accounts) : [];
  const all = [ch, ...accounts].filter((x) => x && typeof x === 'object');
  const error = all.map((x) => x.lastError).find((e) => typeof e === 'string' && e) ?? '';
  const live = accounts.length ? accounts : [ch];
  const up = (x) => x.configured !== false && x.running !== false && (x.connected === true || (x.connected === undefined && x.running === true));
  const connected = ch.configured !== false && ch.running !== false && live.length > 0 && live.every(up);
  const last = (key) => Math.max(0, ...all.map((x) => num(x[key])));
  const say = (x) => `configured ${String(x.configured)}, running ${String(x.running)}, connected ${String(x.connected)}`;
  return {
    connected, error: String(error).slice(0, 200), lastInboundAt: last('lastInboundAt'), lastOutboundAt: last('lastOutboundAt'),
    detail: `channel: ${say(ch)}; ${accounts.length} account(s)${accounts.length ? `: ${accounts.map(say).join(' | ')}` : ''}${error ? `; last error: ${String(error).slice(0, 200)}` : ''}`,
  };
}

/**
 * The route bindings of openclaw.json: this agent bound to each Telegram
 * account the config has, and no telegram binding of it to an account that is
 * not there. Without one a bot's chats go to OpenClaw's own default agent.
 */
export function readBindings(config, agentId) {
  const accounts = Object.keys(config?.channels?.telegram?.accounts ?? {}).map((a) => a.toLowerCase());
  const bindings = (Array.isArray(config?.bindings) ? config.bindings : []).filter((b) => b && b.match?.channel === 'telegram');
  if (!accounts.length) return { ok: false, detail: 'the config has no Telegram account' };
  const acct = (b) => String(b.match?.accountId ?? '').toLowerCase();
  const mine = bindings.filter((b) => b.agentId === agentId).map(acct);
  const unrouted = accounts.filter((a) => !mine.includes(a));
  const gone = mine.filter((a) => !accounts.includes(a));
  const elsewhere = bindings.filter((b) => b.agentId !== agentId && accounts.includes(acct(b))).length;
  const wrong = [
    unrouted.length ? `${unrouted.length} account(s) with no route to this agent` : '',
    gone.length ? `${gone.length} route(s) to an account that is gone` : '',
    elsewhere ? `${elsewhere} route(s) of its account to another agent` : '',
  ].filter(Boolean);
  return { ok: !wrong.length, detail: wrong.length ? wrong.join('; ') : `${accounts.length} account(s), each routed to this agent` };
}

/** What `openclaw message send --json` said: sent, or why not, in words the owner can act on. */
export function judgeSend(res, botUsername) {
  const out = String(res?.out ?? '');
  let j;
  try { j = JSON.parse(out.slice(out.search(/[[{]/))); } catch { /* its text is all there is */ }
  const text = out.replace(/\s+/g, ' ').slice(-300);
  if (/can't initiate conversation|bot was blocked|chat not found|Forbidden/i.test(out)) {
    return { ok: false, detail: `Telegram refuses a first message from a bot: open @${botUsername} in Telegram and press Start once (or run the test with --inbound), then run it again` };
  }
  const failed = res?.code !== 0 || j?.ok === false || j?.error || /\b(error|failed)\b/i.test(j ? '' : out);
  if (failed) return { ok: false, detail: `the send failed (exit ${res?.code}): ${text || 'no reason given'}` };
  return { ok: true, detail: 'sent' };
}

/**
 * What the agent's own sessions (`openclaw sessions list --agent <slug> --json`)
 * show of a Telegram chat since `since` (ms). The gateway's counters cannot be
 * read for this: `openclaw health` from a new process gives lastInboundAt and
 * lastOutboundAt as null on 2026.9.8, and `sessions list` without --agent reads
 * the `main` agent's empty store (the first real run, 2026-11-30).
 *   got       a session a Telegram sender takes part in was touched since then
 *   answered  and its last run finished, with output, not aborted
 */
export function telegramTurn(listed, since) {
  const sessions = Array.isArray(listed?.sessions) ? listed.sessions : [];
  const fromTelegram = (x) => (Array.isArray(x?.participants) && x.participants.some((p) => p?.identity?.pluginId === 'telegram'))
    || /:telegram:/.test(String(x?.runtimePolicySessionKey ?? '')) || /:telegram:/.test(String(x?.key ?? ''));
  const at = (x) => Math.max(num(x?.lastInteractionAt), num(x?.updatedAt));
  const mine = sessions.filter((x) => x && typeof x === 'object' && fromTelegram(x) && at(x) >= since);
  const answered = mine.some((x) => x.status === 'done' && num(x.outputTokens) > 0 && x.abortedLastRun !== true);
  return { got: mine.length > 0, answered, detail: `${sessions.length} session(s), ${mine.length} from Telegram since the prompt${mine.length ? `, status ${mine.map((x) => String(x.status).slice(0, 20)).join(', ')}` : ''}` };
}

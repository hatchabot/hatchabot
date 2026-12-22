#!/usr/bin/env node
/**
 * Telegram on a real agent, with a throwaway bot (HB-1604). Every other live
 * test makes web-only agents, so nothing proved that a bot still connects,
 * that its chats are routed to its agent, or that a message gets through.
 *
 *   node scripts/telegram-scenarios.mjs [--inbound] [--wait <minutes>] [--keep]
 *   (scripts/live.mjs runs it: node scripts/live.mjs run telegram [-- --inbound])
 *
 * The bot: one made with @BotFather for this test alone, its token in
 * ~/.config/hatchabot/telegram-live-test.token (mode 600), outside the repo.
 * Without the file the run is a SKIP. Never a pool bot, never a real agent's.
 *
 *   T1 an agent given the bot rebuilds, its gateway reports Telegram connected,
 *      and its chats are routed to this agent (not OpenClaw's default one)
 *   T2 the agent's gateway sends a message to the owner's own Telegram
 *      (the owner must have pressed Start on the bot once: T3 does that)
 *   T3 with --inbound: a message the owner sends to the bot from their phone
 *      reaches the agent (a pairing request, if one comes, is approved as the
 *      owner's own), and the agent answers it. A bot cannot be sent a message
 *      by another bot, so this part needs a person; without --inbound it is
 *      not run, and the run says so.
 *
 * At the end the agent is deleted. The app parks a pasted bot among the spare
 * bots when its agent goes; the test takes it out of the pool again at once,
 * before and after, so no real agent is ever handed it.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { api, cleanupAgents, inAgent, log, requireRoom, scenario, sleep, summary } from './live-lib.mjs';
import { judgeSend, readBindings, telegramHealth, telegramTurn } from './telegram-live-helpers.mjs';

const owned = new Set();
const PREFIX = 'tg-live';
const args = process.argv.slice(2);
const keep = args.includes('--keep');
const inbound = args.includes('--inbound');
const waitMin = Number(args[args.indexOf('--wait') + 1]) > 0 && args.includes('--wait') ? Number(args[args.indexOf('--wait') + 1]) : 4;
const TOKEN_FILE = join(homedir(), '.config', 'hatchabot', 'telegram-live-test.token');
const CONFIG = '/home/node/.openclaw/openclaw.json';

/** The agent settled RUNNING and not busy. Not live-lib's `settle`: that one deletes any test agent found with a bot. */
async function settled(id, minutes = 25) {
  const deadline = Date.now() + minutes * 60_000;
  let last;
  while (Date.now() < deadline) {
    last = (await api(`/v1/agents/${id}`)).json;
    if (last.state === 'RUNNING' && !last.busy) return last;
    if (last.state === 'FAILED') throw new Error(`FAILED: ${last.stateReason ?? 'no reason'}`);
    await sleep(5000);
  }
  throw new Error(`still ${last?.state}${last?.busy ? ' (busy)' : ''} after ${minutes} min`);
}

/** The test's bot out of the spare pool, where a deleted agent's pasted bot is parked. Only ever this bot. */
async function unpark(username) {
  const pool = (await api('/v1/pool')).json;
  const row = (pool?.bots ?? []).find((b) => String(b.username).toLowerCase() === username.toLowerCase());
  if (!row) return 'not in the pool';
  if (row.leasedTo) return `in use by an agent (${row.leasedToName ?? 'one of yours'})`;
  const r = await api(`/v1/pool/${encodeURIComponent(row.username)}`, { method: 'DELETE' });
  return r.status === 200 ? 'taken out of the pool' : `could not be taken out of the pool: ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`;
}

const inJson = async (agent, argv, ms = 120_000) => {
  const r = await inAgent(agent, argv, ms);
  try { return JSON.parse(r.out.slice(r.out.search(/[[{]/))); } catch { return undefined; }
};
const configOf = (agent) => inJson(agent, ['cat', CONFIG], 60_000);

let botUsername = '';
let skipped = false;

async function main() {
  if (!existsSync(TOKEN_FILE)) {
    skipped = true;
    log(`SKIP — no throwaway bot: put a @BotFather token for a bot no agent uses in ${TOKEN_FILE} (mode 600). docs/live-tests.md`);
    return;
  }
  const token = readFileSync(TOKEN_FILE, 'utf8').trim();
  // Telegram itself says whose token it is; the token goes nowhere else.
  const me = await fetch(`https://api.telegram.org/bot${token}/getMe`, { signal: AbortSignal.timeout(20_000) }).then((r) => r.json()).catch(() => undefined);
  if (!me?.ok || !me.result?.username) throw new Error(`Telegram refuses the token in ${TOKEN_FILE} (${me?.description ?? 'no answer'}): make a new one with @BotFather.`);
  botUsername = me.result.username;
  log(`the test bot is @${botUsername}: ${await unpark(botUsername)}`);
  await requireRoom(1);

  const profiles = (await api('/v1/ai-profiles')).json;
  const hosts = (await api('/v1/hosts')).json;
  const made = await api('/v1/agents', { method: 'POST', body: { name: `${PREFIX} ${Date.now().toString(36)}`, aiProfileId: (profiles.find((p) => p.defaultSource) ?? profiles[0]).id, hostId: hosts.find((h) => h.kind === 'local')?.id, telegram: false } });
  if (made.status >= 300) throw new Error(`create: ${made.status} ${JSON.stringify(made.json)}`);
  owned.add(made.json.id);
  let agent = await settled(made.json.id);
  log(`agent ${agent.name}`);

  await scenario('T1 the bot connects, and its chats are routed to this agent', async () => {
    const attach = await api(`/v1/agents/${agent.id}/telegram`, { method: 'POST', body: { token } });
    if (attach.status >= 300) return [['the app takes the bot for the agent', false, `${attach.status} ${JSON.stringify(attach.json).slice(0, 300)}`]];
    await sleep(3000);
    agent = await settled(agent.id);
    const channels = (await api(`/v1/agents/${agent.id}/channels`)).json;
    // The gateway connects a moment after it starts.
    let health;
    for (let i = 0; i < 12; i++) {
      health = telegramHealth(await inJson(agent, ['openclaw', 'health', '--json']));
      if (health.connected) break;
      await sleep(10_000);
    }
    const routes = readBindings(await configOf(agent), agent.slug);
    return [
      ['the app takes the bot for the agent, and the agent rebuilds with it', String(agent.botUsername ?? '').toLowerCase() === botUsername.toLowerCase(), `the agent's bot: ${agent.botUsername ?? 'none'}`],
      ['the app lists Telegram among its chat apps', (channels?.channels ?? []).some((c) => c.kind === 'telegram'), JSON.stringify(channels).slice(0, 300)],
      ["its gateway reports Telegram configured, running and connected, with no error", health.connected && !health.error, health.detail],
      ['its Telegram chats are routed to this agent, and to no account that is gone', routes.ok, routes.detail],
    ];
  });

  // The owner's own Telegram id, as the app seeded it into the bot's allow list. Never printed.
  const ownerTarget = async () => {
    const cfg = await configOf(agent);
    const accounts = cfg?.channels?.telegram?.accounts ?? {};
    for (const [id, a] of Object.entries(accounts)) {
      const to = (Array.isArray(a?.allowFrom) ? a.allowFrom : []).map(String).find((x) => /^\d+$/.test(x));
      if (to) return { account: id, to };
    }
    return undefined;
  };

  if (inbound) {
    await scenario('T3 a message from the owner reaches the agent, and it answers', async () => {
      // Read from the agent's own sessions: the health counters are null from a new process (telegramTurn).
      const since = Date.now() - 5000;
      console.log(`\n>>> Open Telegram, find @${botUsername}, press Start and send it any message (for example "hello"). Waiting up to ${waitMin} minutes.\n`);
      const deadline = Date.now() + waitMin * 60_000;
      let approved = 'none came (the owner is already known to it)'; let got = false; let answered = false; let seen = 'its sessions were not read';
      while (Date.now() < deadline && !(got && answered)) {
        await sleep(8000);
        const knocks = (await api(`/v1/agents/${agent.id}/pairing`)).json;
        const knock = Array.isArray(knocks) ? knocks.find((k) => k.kind === 'telegram' || !k.kind) : undefined;
        if (knock?.code) {
          const r = await api(`/v1/agents/${agent.id}/pairing/approve`, { method: 'POST', body: { code: knock.code, kind: 'telegram', asSelf: true } });
          approved = r.status < 300 ? 'approved as the owner\'s own' : `refused: ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`;
          if (r.status < 300) console.log(`\n>>> Paired. Send @${botUsername} one more message now.\n`);
          continue;
        }
        const turn = telegramTurn(await inJson(agent, ['openclaw', 'sessions', 'list', '--agent', agent.slug, '--json']), since);
        ({ got, answered } = turn); seen = turn.detail;
      }
      return [
        ['a pairing request, if one came, was approved', !/^refused/.test(approved), approved],
        ['the message reached the agent', got, `nothing arrived in ${waitMin} minutes (${seen})`],
        ['the agent finished its answer to it', answered, seen],
      ];
    });
  }

  await scenario("T2 the agent's gateway sends a message to the owner's Telegram", async () => {
    const target = await ownerTarget();
    if (!target) return [["the owner's Telegram is known to the bot", false, `nobody is on the bot's allow list: link your Telegram to your account (send any agent of yours a message), or run this test once with --inbound`]];
    const sent = await inAgent(agent, ['openclaw', 'message', 'send', '--channel', 'telegram', '--account', target.account, '--target', target.to,
      '--message', `Hatchabot live test: a message from a test agent through @${botUsername}. Nothing to do.`, '--silent', '--json'], 120_000);
    const j = judgeSend(sent, botUsername);
    return [['Telegram took the message', j.ok, j.detail]];
  });

  if (!inbound) log('SKIP T3 — a message in from a person was not checked: run it with -- --inbound and send the bot a message from your phone. docs/live-tests.md');
}

main()
  .catch((err) => log(`✗ ${err.message || err}`))
  .finally(async () => {
    if (!keep) {
      await cleanupAgents(owned);
      // The deleted agent's bot is parked among the spares: out again, so no real agent is handed it.
      if (botUsername) {
        let said = '';
        for (let i = 0; i < 6; i++) { said = await unpark(botUsername).catch((e) => String(e)); if (!/in use/.test(said)) break; await sleep(5000); }
        log(`cleanup: @${botUsername} ${said}`);
        if (/could not|in use/.test(said)) { log(`✗ @${botUsername} is still among the spare bots: remove it under Settings → Messaging, or a new agent may be given it`); process.exitCode = 1; return; }
      }
    }
    if (skipped) { process.exitCode = 0; return; }
    process.exitCode = summary() ? 0 : 1;
  });

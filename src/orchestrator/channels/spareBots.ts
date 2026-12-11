import type { CompositeTelegramProvisioner } from '../../channels/composite.js';
import { ConnectorError } from '../../channels/connector.js';
import { InvalidBotTokenError, verifyBotToken } from '../../channels/telegramManual.js';
import { mayNameWearer, wearerViewer, wearerWords } from '../../domain/botWearer.js';
import type { SecretStore } from '../../secrets/secretStore.js';
import type { Store } from '../../store/store.js';
import { telegramRefusedToken, telegramUnanswered, TOKEN_CHECK_THROTTLED, type ChangeAnswer, type ChangeCaller } from './botChanges.js';
import type { ChatBots } from './chatBots.js';
import { poolRef, publicDiscordBot, type DiscordBotRow, type PoolViewer } from './discordPool.js';

/**
 * The spare pools (HB-1621): bots parked with their tokens, ready for the
 * next agent, as operations of the channels service. Telegram's pool (the
 * provisioner's, src/channels/telegramPool.ts): a bot parked by its token,
 * taken out, and asked about again. The Slack and Discord pool (the store's
 * `discord_bots`, discordPool.ts): a bot parked, asked about again and taken
 * out, and what a person is shown of it.
 *
 * A bot is parked as its parker's own; a house bot, anyone's to take, is the
 * machine owner's to give and to take out. Each operation answers what the
 * route sends as it is (`ChangeAnswer`): the route asks who the caller is and
 * reads the body, then hands both here. Nothing here knows about HTTP. No
 * state of its own.
 */
export interface SpareBots {
  /**
   * Telegram: a bot parked by its token (`token`, trimmed, not empty),
   * checked with Telegram first: the caller's own, or the house's
   * (`shared`, which the route lets only the machine owner ask for).
   */
  parkTelegram(ask: { token: string; shared: boolean }, caller: ChangeCaller): Promise<ChangeAnswer>;
  /**
   * Telegram: a parked bot taken out of the pool, by whoever parked it or the
   * machine owner. Another's private one is answered as a name nobody parked
   * (HB-1744); a house bot, which everyone is shown, is the machine owner's.
   */
  removeTelegram(username: string, caller: ChangeCaller): Promise<ChangeAnswer>;
  /**
   * Telegram: a parked bot asked about again: does its token still work, and
   * what is the bot called now (a house bot's name to the machine owner alone:
   * it may still be its last wearer's, HB-1748). Another's private one: as a
   * name nobody parked.
   */
  recheckTelegram(username: string, caller: ChangeCaller): Promise<ChangeAnswer>;
  /**
   * Slack or Discord: the spares this viewer may take, and the bots agents
   * wear right now. A house bot says which agents wore it only to whom they
   * may be named (publicDiscordBot, HB-1749).
   */
  view(kind: SpareKind, caller: Pick<ChangeCaller, 'me' | 'ownsMachine'>): SpareView;
  /**
   * Slack or Discord: a bot parked by its token(s), checked with the
   * platform, stored under the pool, never answered. `fields`: the body as
   * it came (each of the app's fields read as text); `refusal`: it was not
   * of its shape, refused in its turn with the route's words for it.
   */
  park(kind: SpareKind, ask: { fields: Record<string, unknown>; shared: boolean } | { refusal: string }, caller: ChangeCaller): Promise<ChangeAnswer>;
  /** Slack or Discord: a parked bot asked about again (rooms it joined, warnings cleared). */
  recheck(kind: SpareKind, id: string, caller: ChangeCaller): Promise<ChangeAnswer>;
  /** Slack or Discord: a parked bot forgotten: its stored token discarded; the bot itself lives on at the platform. */
  remove(kind: SpareKind, id: string, caller: ChangeCaller): Promise<ChangeAnswer>;
}

/** The apps whose spares the store keeps. */
export type SpareKind = 'discord' | 'slack';

/** What a person is shown of one app's pool. */
export interface SpareView {
  kind: SpareKind;
  bots: Array<ReturnType<typeof publicDiscordBot>>;
  inUse: Array<{ applicationId: string; botName?: string; servers: Array<{ id: string; name: string }>; team?: string; agentId: string; agentName: string; mine: boolean; shared: boolean }>;
  availableBots: number;
}

/** What the spare pools need from the process they run in. Functions only, so a test hands them fakes. */
export interface SpareBotsDeps {
  store: Store;
  /** The stored tokens. */
  secrets: Pick<SecretStore, 'get' | 'put' | 'delete'>;
  /** Telegram's provisioner: its pool. */
  channel: Pick<CompositeTelegramProvisioner, 'pool'>;
  /** Telegram's Bot API, as the routes hand it in (the global fetch without one; a test's stand-in with one). */
  telegramFetch?: typeof fetch;
}

const answer = (status: number, body: Record<string, unknown>): ChangeAnswer => ({ status, body });
const refuse = (status: number, error: string): ChangeAnswer => ({ status, body: { error } });
/** A Telegram bot by a name that is not parked, or not one the caller may act on: the one answer for both (HB-1744). */
const NO_SUCH_TELEGRAM_SPARE = 'No such bot in the pool.';

export function createSpareBots(deps: SpareBotsDeps, bots: Pick<ChatBots, 'connectorFor'>): SpareBots {
  const { store, secrets } = deps;
  const { connectorFor } = bots;
  /** The spares a caller may take now: their own and the house's, by the owner's "own bots only". */
  const telegramSpares = (me: string) => deps.channel.pool.availableCount(me, store.ownerPrefs(me).ownBotsOnly);
  /** The pool's row for a Telegram bot, by its name in any case (a Telegram handle's), whoever parked it. */
  const poolRow = (username: string) => deps.channel.pool.list().find((b) => b.username.toLowerCase() === username.toLowerCase());
  /**
   * A parked Telegram bot the caller may act on, by its name in any case (a
   * Telegram handle's): their own, the house's, or anyone's to the machine
   * owner. Another person's private spare is not there for them: told apart
   * from a name nobody parked, any account could ask, name by name, which
   * bots the others keep (HB-1744). The Slack and Discord pool's parkedFor.
   */
  const parkedTelegramFor = (caller: ChangeCaller, username: string) => {
    const row = poolRow(username);
    return !row || (row.ownerId && row.ownerId !== caller.me && !caller.ownsMachine()) ? undefined : row;
  };

  // ---- Telegram's spare bots (telegramPool.ts) -------------------------------
  // Stock the pool from the app: verify the token against Telegram, then store
  // it. Refuses a bot that is currently some agent's live identity, and one
  // someone else parked (HB-1746).
  const parkTelegram: SpareBots['parkTelegram'] = async (ask, caller) => {
    const token = ask.token;
    // The login throttle, on token checks too: a pasted token is checked with
    // the platform, and a bad one counts like a wrong password (2026-09-25).
    if (caller.throttled()) return refuse(429, TOKEN_CHECK_THROTTLED);
    let username: string;
    try {
      // Telegram as the routes are handed it, as every other call to it here (HB-1447).
      username = await verifyBotToken(token, deps.telegramFetch ?? fetch);
    } catch (err) {
      // Telegram not answering is no strike against the person: 503, try again.
      if (!(err instanceof InvalidBotTokenError)) throw err;
      caller.refused();
      return refuse(400, err.userMessage);
    }
    const using = store.findAgentUsingAccount(username);
    if (using) {
      // Named to whom may see that agent (its owner, its members, the machine owner): a token in hand does not buy other agents' names (wearerWords).
      const who = wearerWords(using, wearerViewer(store, caller.me, caller.ownsMachine()), (name) => `agent "${name}"`);
      return refuse(409, `@${username} is the live identity of ${who} — it can't also sit in the pool.`);
    }
    // Parked already by someone else, the house's or another person's: a token
    // in hand does not make it the caller's. Parked again, the pool's upsert
    // moved the row to them, out of everyone else's list and leases, and a
    // house bot was then theirs to take out (HB-1746). The machine owner gives
    // and takes house bots; your own bot parked again is the same park. The
    // Discord park's words: a token holder learns nothing new (the attach
    // already tells them a bot is a spare in the pool).
    // Every match in any case: the pool's upsert writes the lower-case row, which may not be the one found first.
    const twins = deps.channel.pool.list().filter((b) => b.username.toLowerCase() === username.toLowerCase());
    if (twins.some((b) => b.ownerId !== caller.me) && !caller.ownsMachine()) return refuse(409, 'That bot is already parked.');
    // Yours by default — a token belongs to whoever minted it. `shared: true`
    // explicitly donates it as a house bot anyone here can lease.
    await deps.channel.pool.addToPool(username, token, ask.shared ? null : caller.me);
    return answer(201, { username, availableBots: telegramSpares(caller.me) });
  };

  const removeTelegram: SpareBots['removeTelegram'] = async (username, caller) => {
    const row = parkedTelegramFor(caller, username);
    if (!row) return refuse(404, NO_SUCH_TELEGRAM_SPARE);
    // Your own, or the machine owner's. A house bot (no owner) is the latter:
    // refused by name, as everyone is shown it (GET /v1/pool), so the 403
    // tells the caller nothing they cannot list.
    if (!row.ownerId && !caller.ownsMachine()) {
      return refuse(403, `@${row.username} is a house bot, shared with everyone here: only the account that set up this machine can remove it.`);
    }
    try {
      await deps.channel.pool.removeFromPool(row.username);
    } catch (err) {
      return refuse(409, String(err instanceof Error ? err.message : err));
    }
    return answer(200, { removed: true, availableBots: telegramSpares(caller.me) });
  };

  /** Ask Telegram about a parked bot: does the token still work, and what is the bot called now. */
  const recheckTelegram: SpareBots['recheckTelegram'] = async (username, caller) => {
    const row = parkedTelegramFor(caller, username);
    if (!row) return refuse(404, NO_SUCH_TELEGRAM_SPARE);
    // A house bot an agent wears (leased, or named by a live agent's row) is
    // the machine owner's to ask about: a lease renames it to its agent, so
    // Telegram's answer would name an agent GET /v1/pool withholds from other
    // accounts (HB-0036), asked with the house's token on their say-so. The
    // page shows it in use and offers no Re-check (HB-1744 review).
    if (!row.ownerId && !caller.ownsMachine() && (row.leasedTo || store.findAgentUsingAccount(row.username))) {
      return refuse(409, `@${row.username} is in use by an agent.`);
    }
    let token: string;
    try { token = await secrets.get(row.secretRef); } catch { return refuse(409, 'The stored token is missing — delete it from the pool and add it again.'); }
    let status: number;
    let body: { ok?: boolean; result?: { username?: string; first_name?: string; can_join_groups?: boolean } };
    try {
      const res = await (deps.telegramFetch ?? fetch)(`https://api.telegram.org/bot${token}/getMe`, { signal: AbortSignal.timeout(6000) });
      status = res.status;
      body = (await res.json().catch(() => ({}))) as typeof body;
    } catch {
      return refuse(502, "Couldn't reach Telegram — try again.");
    }
    // A body of JSON null is no answer either, not a 500 (HB-1260 review).
    if (!body?.ok || !body.result) {
      // Only Telegram's own "no" is a dead token: a rate limit or an outage
      // told the owner to delete a healthy spare (HB-1260).
      if (telegramRefusedToken(status, body)) return answer(200, { username: row.username, alive: false, warnings: ['Telegram refused this token: the bot was deleted or its token reset at BotFather. Delete it here.'] });
      return refuse(502, telegramUnanswered(status));
    }
    // What Telegram calls a house bot may still be the agent that wore it
    // last: a lease renames it to its agent, and once it is let go its idle
    // name waits IDLE_RENAME_DELAY_MS (telegramPool.ts release), longer while
    // Telegram's quota defers it. The pool keeps no last wearer, so a house
    // bot's name is the machine owner's alone (mayNameWearer); the page says
    // it answers, with no name (HB-1748). A bot a person parked is only ever
    // their agents' to wear, and only they and the machine owner reach here.
    const named = !!row.ownerId || mayNameWearer(undefined, wearerViewer(store, caller.me, caller.ownsMachine()));
    return answer(200, {
      username: row.username, alive: true, ...(named ? { botName: body.result.first_name } : {}),
      warnings: body.result.can_join_groups ? [] : ['Groups are off at BotFather (/setjoingroups).'], checkedAt: new Date().toISOString(),
    });
  };

  // ---- spare Discord bots and Slack apps (discordPool.ts) -------------------
  /**
   * Who is shown a parked bot of this app (publicDiscordBot): the caller, the
   * agents they may see (the naming rule's, wearerViewer), and whether the
   * app renames a bot for the agent that wears it, which makes a house bot's
   * name its last wearer's (HB-1749).
   */
  const viewerOf = (kind: SpareKind, caller: Pick<ChangeCaller, 'me' | 'ownsMachine'>): PoolViewer => ({
    ...wearerViewer(store, caller.me, caller.ownsMachine()), me: caller.me,
    owns: (agentId) => store.accessRole(agentId, caller.me) === 'owner',
    renamesBots: !!connectorFor(kind)?.rename,
  });
  /**
   * The spare-bot pool, per app: Discord bots and Slack apps park here with
   * their tokens, name and rooms, and an agent's Set up… (or `pooled`) takes
   * one. One view: the spares this viewer may take, and the bots agents wear
   * right now — the machine owner sees everyone's, others their own and the
   * shared ones (Telegram's roster rule).
   */
  const view: SpareBots['view'] = (kind, caller) => {
    const me = caller.me;
    const rows = caller.ownsMachine() ? store.listAllDiscordBots(kind) : store.listDiscordBots(me, kind);
    const inUse = store.listAllActiveAgents()
      .filter((a) => caller.ownsMachine() || a.ownerId === me)
      .flatMap((a) => {
        const ch = store.getChannelForAgent(a.id, kind);
        if (!ch) return [];
        const st = (ch.settings ?? {}) as Record<string, unknown>;
        return [{
          applicationId: ch.accountId, botName: typeof st.botName === 'string' ? st.botName : undefined,
          servers: Array.isArray(st.servers) ? (st.servers as Array<{ id: string; name: string }>) : [],
          team: typeof st.team === 'string' ? st.team : undefined,
          agentId: a.id, agentName: a.name, mine: a.ownerId === me, shared: st.pooledShared === true,
        }];
      });
    return { kind, bots: rows.map((b) => publicDiscordBot(b, viewerOf(kind, caller))), inUse, availableBots: store.listDiscordBots(me, kind).filter((b) => !b.archivedFor).length };
  };
  /** A parked bot of this app the caller may see: their own, the house's, or anyone's to the machine owner. */
  const parkedFor = (caller: ChangeCaller, id: string, kind: SpareKind): DiscordBotRow | undefined => {
    const b = store.getDiscordBot(id);
    if (!b || (b.kind ?? 'discord') !== kind || (b.ownerId !== null && b.ownerId !== caller.me && !caller.ownsMachine())) return undefined;
    return b;
  };
  /** Park a bot by its token(s): checked with the platform, stored under the pool, never returned. */
  const park: SpareBots['park'] = async (kind, ask, caller) => {
    const conn = connectorFor(kind);
    if (!conn) return refuse(404, `${kind} is not available.`);
    if ('refusal' in ask) return refuse(400, ask.refusal);
    const body: Record<string, string> = {};
    for (const f of conn.fields) body[f.key] = String(ask.fields[f.key] ?? '');
    const shared = ask.shared;
    if (shared && !caller.ownsMachine()) return refuse(403, 'Only the machine owner can share a bot with everyone.');
    if (caller.throttled()) return refuse(429, TOKEN_CHECK_THROTTLED);
    let verified;
    try { verified = await conn.verify(body); }
    catch (err) {
      if (!(err instanceof ConnectorError)) throw err;
      // A busy platform (429/5xx) is not a refused token, as on attach: ten
      // of them used up the allowance, and the good token after was a 429 (HB-0993).
      if (!err.busy) caller.refused();
      return refuse(400, err.userMessage);
    }
    const accountId = verified.accountId;
    /** Connected to an agent, or parked already: refused, in the words of each. */
    const takenNow = (): ChangeAnswer | undefined => {
      const using = store.findAgentUsingAccount(accountId, kind);
      if (using) return refuse(409, `That bot is connected to ${using.ownerId === caller.me ? `"${using.name}"` : 'another agent'}. Remove it there first — it parks itself here.`);
      if (store.getDiscordBot(accountId)) return refuse(409, 'That bot is already parked.');
      return undefined;
    };
    const taken = takenNow();
    if (taken) return taken;
    const st = verified.settings as Record<string, unknown>;
    const ref = poolRef(kind, accountId);
    await secrets.put(ref, conn.secretValue(body));
    // Asked again with nothing awaited before the write: while the token was
    // stored, an agent connected this bot (a pasted token), or another holder
    // of it parked it. Written anyway, the row was a spare of a bot an agent
    // wears, which that agent's detach then parked as its own owner's over it
    // (the HB-1747 move), or the other park's row was overwritten (HB-1751).
    // The token just stored goes, unless a row now names it (the same key is
    // the other park's) or an agent wears the bot: its detach parks it under
    // this key, and that park may have put it there already (HB-1751 review
    // 2). The key is then left; the detach's put overwrites it.
    const takenMeanwhile = takenNow();
    if (takenMeanwhile) {
      if (!store.findAgentUsingAccount(accountId, kind) && store.getDiscordBot(accountId)?.secretRef !== ref) await secrets.delete(ref).catch(() => {});
      return takenMeanwhile;
    }
    const row: DiscordBotRow = {
      applicationId: verified.accountId, botUserId: typeof st.botUserId === 'string' ? st.botUserId : undefined, botName: typeof st.botName === 'string' ? st.botName : undefined,
      secretRef: ref, ownerId: shared ? null : caller.me,
      servers: Array.isArray(st.servers) ? (st.servers as DiscordBotRow['servers']) : [], warnings: verified.warnings,
      addToServerUrl: verified.addToServerUrl, checkedAt: new Date().toISOString(), addedAt: new Date().toISOString(), kind,
    };
    store.upsertDiscordBot(row);
    return answer(200, { bot: publicDiscordBot(row, viewerOf(kind, caller)), ...view(kind, caller) });
  };
  /** Ask the platform again about a parked bot (rooms it joined, warnings cleared). */
  const recheck: SpareBots['recheck'] = async (kind, id, caller) => {
    const b = parkedFor(caller, id, kind);
    if (!b) return refuse(404, 'No such parked bot.');
    const conn = connectorFor(kind)!;
    let secret: string;
    try { secret = await secrets.get(b.secretRef); } catch { return refuse(409, 'That parked bot has lost its token — delete it and park it again.'); }
    let verified;
    try { verified = await conn.verify(conn.credsFromSecret(secret)); }
    catch (err) { if (err instanceof ConnectorError) return refuse(400, err.userMessage); throw err; }
    // Judged against the row as it is NOW: removed, or taken by an agent,
    // while the platform was asked, the old snapshot written back brought it
    // back as a spare (pointing at a deleted token, or in use) (HB-0987).
    const cur = store.getDiscordBot(b.applicationId);
    if (!cur || cur.secretRef !== b.secretRef || cur.addedAt !== b.addedAt || (cur.kind ?? 'discord') !== kind
      || store.findAgentUsingAccount(b.applicationId, kind)) {
      return refuse(409, 'That parked bot changed meanwhile (removed, or taken by an agent) — look again.');
    }
    const st = verified.settings as Record<string, unknown>;
    const next: DiscordBotRow = { ...cur, botName: typeof st.botName === 'string' ? st.botName : cur.botName, servers: Array.isArray(st.servers) ? (st.servers as DiscordBotRow['servers']) : cur.servers, warnings: verified.warnings, addToServerUrl: verified.addToServerUrl ?? cur.addToServerUrl, checkedAt: new Date().toISOString() };
    store.upsertDiscordBot(next);
    return answer(200, { bot: publicDiscordBot(next, viewerOf(kind, caller)) });
  };
  /** Forget a parked bot: the stored token is discarded; the bot itself lives on at the platform. A shared bot is the machine owner's to delete. */
  const remove: SpareBots['remove'] = async (kind, id, caller) => {
    const b = parkedFor(caller, id, kind);
    if (!b) return refuse(404, 'No such parked bot.');
    if (b.ownerId === null && !caller.ownsMachine()) return refuse(403, 'A shared bot is the machine owner\'s to delete.');
    await secrets.delete(b.secretRef).catch(() => {});
    store.deleteDiscordBot(b.applicationId);
    return answer(200, { deleted: b.applicationId, ...view(kind, caller) });
  };

  return { parkTelegram, removeTelegram, recheckTelegram, view, park, recheck, remove };
}

import { ownerReplyLookup } from '../ownerReplies.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import QRCode from 'qrcode';
import { z } from 'zod';
import { slackManifest } from '../../channels/slack.js';
import { mayNameWearer, wearerViewer } from '../../domain/botWearer.js';
import { telegramRefusedToken } from '../../channels/telegramManual.js';
import { setTelegramDisplayName } from '../../channels/telegramName.js';
import { auditBots, type HostBots } from '../../orchestrator/channels/bots.js';
import type { ChangeCaller } from '../../orchestrator/channels/botChanges.js';
import { pairingKind, type Knock } from '../../orchestrator/channels/knocks.js';
import type { SpareKind } from '../../orchestrator/channels/spareBots.js';
import { AdmitError, announceToMembers, denyPairing, waitingInvitees } from '../../orchestrator/members/members.js';
import { SecretNotFoundError } from '../../secrets/secretStore.js';
import { pinnedPeerFetch } from '../../util/peerAddress.js';
import { sixAtATime } from '../../util/queues.js';
import type { PublicAccessApi } from '../publicAccess.js';
import { isPublic } from '../trust.js';
import { internalPrincipal, ownerIdOf } from '../principal.js';
import { MACHINE_OWNER_ONLY, zodMessage, type RouteContext } from '../routeContext.js';

/**
 * POST /v1/discord-bots and /v1/slack-apps (HB-0814): the app's fields, each
 * read as text as before, and whether it is a house bot.
 */
const ParkBot = z.object({ shared: z.boolean().optional() }).catchall(z.unknown());

/**
 * POST /v1/agents/:id/channels/:kind (HB-0814): the app's fields, or
 * `pooled` (a parked bot's id, or 'first'). A field that is not text is left
 * out, which the connector words as missing, as before.
 */
const ConnectApp = z.record(z.string(), z.unknown());

/** POST /v1/agents/:id/pairing/approve (HB-0814): the request's code, its channel, and "That's me". */
const ApprovePairing = z.object({
  code: z.string().optional(),
  kind: z.string().optional(),
  asSelf: z.boolean().optional(),
  /** "Yes, it's <invitee>": the member a named invite still waits for (members.ts waitingInvitees, HB-1519). */
  generation: z.string().min(1).max(200).optional(),
  asMember: z.string().min(1).max(200).optional(),
});

/** POST /v1/agents/:id/pairing/deny (HB-0814): the request's code and its channel. */
const DenyPairing = z.object({
  code: z.string().optional(),
  kind: z.string().optional(),
});

/**
 * Telegram, Discord and Slack: the routes (HB-0808).
 *
 * An agent's bots (Telegram's, and a Slack or Discord app), the spare pools
 * they come from and go back to, the bot census and token reveals, the
 * account's own chat identities, and pairing: who is knocking, approve and
 * deny, and whether anyone may knock. Each route reads its request and
 * words the answer; the rules and their state are the channels service's
 * (`ctx.channels`, src/orchestrator/channels/): `bots` (chatBots.ts),
 * `knocks` (knocks.ts), and the changes in more than one step, whose
 * answer the route sends as it is: `changes` (botChanges.ts), `spares`
 * (spareBots.ts) and `pairing` (pairingChanges.ts). A person's Discord
 * forgotten by every agent is the members service's (`ctx.members.roster`).
 *
 * Invites, the join page and members are memberRoutes.ts, web chat
 * webChat.ts; they reach the door through `ctx.channels.knocks` too.
 */
export function registerChannelRoutes(app: FastifyInstance, ctx: RouteContext, gate?: Pick<PublicAccessApi, 'stepUpRefusal'>): void {
  const { deps, store, secrets, trace, providerFor, ownsLocalHost } = ctx;
  const ownedAgent = ownerReplyLookup(ctx.ownedAgent);
  const {
    connectorList, imageChannelsFor, renameChannelBot, forgetBotName, botSecretRefs,
  } = ctx.channels.bots;
  const { kindForCode, cachedKnocks, forgetKnocks } = ctx.channels.knocks;
  const { changes, spares, pairing } = ctx.channels;
  const { publicChannel, peopleOn } = changes;
  /** Who asks for a bot change: their account, the sign-in throttle a pasted token is checked under, and whether they set this machine up. */
  const caller = (req: FastifyRequest): ChangeCaller => ({
    me: ownerIdOf(req),
    throttled: () => ctx.botTokenThrottle.throttled(req, ownerIdOf(req)),
    refused: () => { ctx.botTokenThrottle.noteFailure(req, ownerIdOf(req)); },
    ownsMachine: () => ownsLocalHost(req),
  });

  // ---- Telegram's spare bots (telegramPool.ts) -------------------------------
  app.get('/v1/pool', async (req) => {
    // Names only of agents this caller may see (its own, one it is a member
    // of; the machine owner every one): a shared house bot held by another
    // account's agent is "in use", not that agent's name (HB-0036). The one
    // rule the Slack and Discord pools and the refusals name it by (mayNameWearer).
    const viewer = wearerViewer(store, ownerIdOf(req), ownsLocalHost(req));
    return {
      // Per-user: YOUR bots plus shared house bots — what a create by this
      // user could actually lease. Tokens are personally owned (their minter
      // can revoke them at BotFather), so one user's parked bot is never
      // another user's next lease.
      availableBots: deps.channel.pool.availableCount(ownerIdOf(req), store.ownerPrefs(ownerIdOf(req)).ownBotsOnly),
      // The roster: the machine owner sees every bot; everyone else their own
      // and the shared house bots — the same rule the Discord pool has.
      ...{
            bots: deps.channel.pool
              .list()
              .filter((b) => ownsLocalHost(req) || !b.ownerId || b.ownerId === ownerIdOf(req))
              .map((b) => ({ ...b, wornBy: b.leasedTo ?? store.findAgentUsingAccount(b.username)?.id }))
              .map((b) => ({ ...b, wearer: b.wornBy ? store.getAgent(b.wornBy) : undefined, named: mayNameWearer(b.wornBy, viewer) }))
              .map((b) => ({
                username: b.username,
                // Leased, or free in the pool while a live agent's channel row
                // still names it (a detach or a delete a restart cut off): in
                // use either way, not a spare to Delete (telegramPool.ts #connectedTo).
                // The agent's id only where its name is shown: to anyone else,
                // `true`, in use and no more (HB-1744 review; the page and the
                // scripts ask it only whether it is set).
                leasedTo: b.wornBy && b.named ? b.wornBy : b.wornBy ? true : undefined,
                // Which agent wears this bot right now — names beat ids in
                // a roster meant for humans.
                leasedToName: b.named ? b.wearer?.name : undefined,
                // Held by no agent any more: its lease outlived its agent, and Delete takes it out (HB-1767).
                agentDeleted: (!!b.leasedTo && b.wearer?.state === 'DELETED') || undefined,
                ownerId: ownsLocalHost(req) ? b.ownerId : undefined, // undefined = shared house bot
                shared: !b.ownerId,
                mine: b.ownerId === ownerIdOf(req),
              })),
          },
    };
  });

  // Stock the pool from the app: verify the token against Telegram, then store
  // it. Refuses a bot that is currently some agent's live identity.
  app.post<{ Body: { token?: string; shared?: boolean } }>('/v1/pool', async (req, reply) => {
    // Any account may park a bot IT minted: the row is scoped to them below,
    // and availableCount() is per-owner. Donating one to the whole house
    // (`shared`) is the machine owner's call, since everyone leases from it.
    if (req.body?.shared && !ownsLocalHost(req)) {
      return reply.code(403).send({ error: 'Only the account that set up this machine can donate a bot to the shared pool. Leave it unshared and it stays yours.' });
    }
    const parsed = z
      .object({ token: z.string().min(1).max(256), shared: z.boolean().optional() })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'Paste a bot token from @BotFather.' });
    const token = parsed.data.token.trim();
    if (!token) return reply.code(400).send({ error: 'Paste a bot token from @BotFather.' });
    // Checked with Telegram, then parked (spareBots.ts parkTelegram).
    const done = await spares.parkTelegram({ token, shared: parsed.data.shared === true }, caller(req));
    return reply.code(done.status).send(done.body);
  });

  /** A parked bot taken out, by whoever parked it or the machine owner (spareBots.ts removeTelegram). */
  app.delete<{ Params: { username: string } }>('/v1/pool/:username', async (req, reply) => {
    const done = await spares.removeTelegram(req.params.username, caller(req));
    return reply.code(done.status).send(done.body);
  });

  /** Ask Telegram about a parked bot: does the token still work, and what is the bot called now (spareBots.ts recheckTelegram). */
  app.post<{ Params: { username: string } }>('/v1/pool/:username/recheck', async (req, reply) => {
    const done = await spares.recheckTelegram(req.params.username, caller(req));
    return reply.code(done.status).send(done.body);
  });

  // A Telegram-bot census: this install's bots (and, with ?consolidated=1, each
  // registered peer's) so the owner can spot idle slots. ?live=1 adds a Telegram
  // getMe/poll check per bot — slower, and it touches the network.
  app.get<{ Querystring: { live?: string; consolidated?: string } }>('/v1/bots', async (req, reply) => {
    if (!ownsLocalHost(req)) return reply.code(403).send({ error: MACHINE_OWNER_ONLY });
    const ownerId = ownerIdOf(req);
    const live = req.query.live === '1' || req.query.live === 'true';
    const hostName = store.listHosts(ownerId).find((h) => h.kind === 'local')?.name ?? 'this server';
    const local = await auditBots({ store, secrets, pool: deps.channel.pool, hostName }, ownerId, { live });
    const hosts: HostBots[] = [local];

    if (req.query.consolidated === '1' || req.query.consolidated === 'true') {
      for (const peer of store.listPeers(ownerId)) {
        try {
          const token = await secrets.get(peer.secretRef);
          // NOT consolidated — the peer returns only its own install, so a ring
          // of peers can't recurse or double-count. Pinned and redirect-refusing,
          // like every call to a peer (pinnedPeerFetch).
          const res = await (deps.peerFetch ?? pinnedPeerFetch)(`${peer.url.replace(/\/$/, '')}/v1/bots?live=${live ? 1 : 0}`, {
            headers: { authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(15000),
          });
          if (!res.ok) {
            hosts.push({ host: peer.name, bots: [], error: `answered ${res.status}` });
            continue;
          }
          const body = (await res.json()) as { hosts?: HostBots[] };
          const peerLocal = body.hosts?.[0];
          hosts.push(peerLocal ? { ...peerLocal, host: peer.name } : { host: peer.name, bots: [], error: 'no data' });
        } catch (err) {
          hosts.push({ host: peer.name, bots: [], error: `unreachable (${String((err as Error)?.message ?? err).slice(0, 60)})` });
        }
      }
    }
    return { hosts };
  });

  // ---- an agent's Telegram bot ---------------------------------------------
  // Telegram is optional: a bot added to a web-only agent (from the pool, or a
  // pasted BotFather token), or taken away (back to the pool, members told).
  // Both are the channels service's (botChanges.ts addTelegram, removeTelegram).
  app.post<{ Params: { id: string }; Body: { token?: string } }>('/v1/agents/:id/telegram', async (req, reply) => {
    const agent = ctx.ownedAgent(req, req.params.id);
    if (!agent) return reply.code(404).send({ error: 'Not found' });
    if (ctx.movedAway(agent, reply)) return reply;
    const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
    const done = await changes.addTelegram(agent, { token }, caller(req));
    if (done.status !== 404 && !ctx.ownedAgent(req, agent.id)) return reply.code(404).send({ error: 'Not found' });
    return reply.code(done.status).send(done.body);
  });

  app.delete<{ Params: { id: string } }>('/v1/agents/:id/telegram', async (req, reply) => {
    const agent = ownedAgent(req, req.params.id);
    if (!agent) return reply.code(404).send({ error: 'Not found' });
    if (ctx.movedAway(agent, reply)) return reply;
    const done = await changes.removeTelegram(agent);
    return reply.code(done.status).send(done.body);
  });

  // ---- Slack and Discord (docs/channels-slack-discord-design.md) ----------
  // Set up by pasting credentials from an app the owner made. Adding is
  // app-only (it carries secrets); each change rebuilds the agent, memory kept.
  /** What each connector asks for, so the set-up sheet is drawn from one source. */
  app.get('/v1/channels/connectors', async () =>
    connectorList().map((c) => ({
      kind: c.kind, label: c.label,
      fields: c.fields.map((f) => ({ key: f.key, label: f.label, pattern: f.pattern.source, help: f.help })),
    })));

  // ---- spare Discord bots and Slack apps (discordPool.ts) ------------------
  // The spare-bot pool, per app: the channels service's (spareBots.ts). The
  // route reads who asks and the body, and sends the answer.
  /** The spares this viewer may take, and the bots agents wear right now (spareBots.ts view). */
  const poolView = (req: FastifyRequest, kind: SpareKind) => spares.view(kind, caller(req));
  /** Park a bot by its token(s): checked with the platform, stored under the pool, never returned (spareBots.ts park). */
  const poolPark = (kind: SpareKind) => async (req: FastifyRequest<{ Body: Record<string, unknown> }>, reply: FastifyReply) => {
    const sent = ParkBot.safeParse(req.body ?? {});
    const ask = sent.success ? { fields: sent.data, shared: sent.data.shared === true } : { refusal: zodMessage(sent.error) };
    const done = await spares.park(kind, ask, caller(req));
    return reply.code(done.status).send(done.body);
  };
  /** Ask the platform again about a parked bot (spareBots.ts recheck). */
  const poolRecheck = (kind: SpareKind) => async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const done = await spares.recheck(kind, req.params.id, caller(req));
    return reply.code(done.status).send(done.body);
  };
  /** Forget a parked bot (spareBots.ts remove). */
  const poolRemove = (kind: SpareKind) => async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const done = await spares.remove(kind, req.params.id, caller(req));
    return reply.code(done.status).send(done.body);
  };
  // Literal paths: the management-chat coverage ledger is checked against them.
  app.get('/v1/discord-bots', async (req) => poolView(req, 'discord'));
  app.post<{ Body: Record<string, unknown> }>('/v1/discord-bots', poolPark('discord'));
  app.post<{ Params: { id: string } }>('/v1/discord-bots/:id/recheck', poolRecheck('discord'));
  app.delete<{ Params: { id: string } }>('/v1/discord-bots/:id', poolRemove('discord'));
  app.get('/v1/slack-apps', async (req) => poolView(req, 'slack'));
  app.post<{ Body: Record<string, unknown> }>('/v1/slack-apps', poolPark('slack'));
  app.post<{ Params: { id: string } }>('/v1/slack-apps/:id/recheck', poolRecheck('slack'));
  app.delete<{ Params: { id: string } }>('/v1/slack-apps/:id', poolRemove('slack'));

  app.get<{ Querystring: { name?: string } }>('/v1/channels/slack/manifest', async (req) =>
    slackManifest(String(req.query?.name ?? '').slice(0, 80)));

  app.get<{ Params: { id: string } }>('/v1/agents/:id/channels', async (req, reply) => {
    const agent = ownedAgent(req, req.params.id);
    if (!agent) return reply.code(404).send({ error: 'Not found' });
    const supported = await imageChannelsFor(agent);
    const mine = store.memberIdentities(agent.id, agent.ownerId);
    return {
      channels: await Promise.all(store.listChannelsForAgent(agent.id).map(async (c) => ({
        ...(c.kind === 'telegram' ? await changes.publicTelegramChannel(agent, c) : publicChannel(c)),
        /** Has the owner's first message on this channel linked them yet? */
        youAreLinked: !!mine[c.kind],
        /** Who it answers on this channel (members linked there). */
        people: peopleOn(agent, c.kind),
      }))),
      imageSupports: ['telegram', ...supported],
      /** The agent-wide door, shown on every card: applies to every app. */
      allowKnocks: !!agent.allowKnocks,
      /** Spare bots ready for a swap, per app. */
      spare: { telegram: deps.channel.pool.availableCount?.(agent.ownerId, store.ownerPrefs(agent.ownerId).ownBotsOnly) ?? 0, discord: store.listDiscordBots(agent.ownerId, 'discord').filter((b) => !b.archivedFor).length, slack: store.listDiscordBots(agent.ownerId, 'slack').filter((b) => !b.archivedFor).length },
    };
  });

  /**
   * Connect a Slack app or Discord bot: its fields pasted, or a parked one
   * (`pooled`). The channels service's (botChanges.ts connectApp).
   */
  app.post<{ Params: { id: string; kind: string }; Body: Record<string, string> }>('/v1/agents/:id/channels/:kind', async (req, reply) => {
    const agent = ownedAgent(req, req.params.id);
    if (!agent) return reply.code(404).send({ error: 'Not found' });
    const sent = ConnectApp.safeParse(req.body ?? {});
    const ask = sent.success
      ? { fields: Object.fromEntries(Object.entries(sent.data).filter((e): e is [string, string] => typeof e[1] === 'string')) }
      : { refusal: zodMessage(sent.error) };
    const done = await changes.connectApp(agent, req.params.kind, ask, caller(req));
    return reply.code(done.status).send(done.body);
  });

  /**
   * Move an agent onto a spare Discord bot or Slack app in one step: the
   * channels service's (botChanges.ts swapApp).
   */
  app.post<{ Params: { id: string; kind: string }; Body: { pooled?: string } }>('/v1/agents/:id/channels/:kind/swap', async (req, reply) => {
    const agent = ownedAgent(req, req.params.id);
    if (!agent) return reply.code(404).send({ error: 'Not found' });
    const pooled = typeof req.body?.pooled === 'string' && req.body.pooled ? req.body.pooled : 'first';
    const done = await changes.swapApp(agent, req.params.kind, { pooled }, caller(req));
    return reply.code(done.status).send(done.body);
  });

  /**
   * Ask the platform again about a connected channel, from the stored token:
   * Discord's server list and its "not in any server yet" / "intent is off"
   * warnings were frozen at connect time, so the card kept nagging after the
   * owner had fixed exactly that. No token is pasted, none is returned. The
   * channels service's (botChanges.ts recheck).
   */
  app.post<{ Params: { id: string; kind: string } }>('/v1/agents/:id/channels/:kind/recheck', async (req, reply) => {
    const agent = ownedAgent(req, req.params.id);
    if (!agent) return reply.code(404).send({ error: 'Not found' });
    const done = await changes.recheck(agent, req.params.kind);
    return reply.code(done.status).send(done.body);
  });

  /** Where a Slack app or Discord bot answers besides DMs (botChanges.ts setAppRooms). */
  app.patch<{ Params: { id: string; kind: string }; Body: { rooms?: { mode?: string; roomId?: string } } }>('/v1/agents/:id/channels/:kind', async (req, reply) => {
    const agent = ownedAgent(req, req.params.id);
    if (!agent) return reply.code(404).send({ error: 'Not found' });
    const r = req.body?.rooms;
    const done = await changes.setAppRooms(agent, req.params.kind, { mode: r?.mode, roomId: r?.roomId });
    return reply.code(done.status).send(done.body);
  });

  /** Take a Slack app or Discord bot away: it is parked for the next agent (botChanges.ts removeApp). */
  app.delete<{ Params: { id: string; kind: string } }>('/v1/agents/:id/channels/:kind', async (req, reply) => {
    const agent = ownedAgent(req, req.params.id);
    if (!agent) return reply.code(404).send({ error: 'Not found' });
    if (ctx.movedAway(agent, reply)) return reply;
    const done = await changes.removeApp(agent, req.params.kind);
    return reply.code(done.status).send(done.body);
  });

  // ---- Telegram groups ------------------------------------------------------
  /**
   * Group-chat readiness: BotFather's two group settings can NOT be changed
   * by any API (they live only in the BotFather chat), but getMe REPORTS
   * them — so the app can show live status next to the quick-help steps
   * instead of leaving the owner to guess which toggle they missed.
   */
  app.get<{ Params: { id: string } }>('/v1/agents/:id/group-readiness', async (req, reply) => {
    const agent = ownedAgent(req, req.params.id);
    const channel = agent && store.getChannelForAgent(agent.id);
    if (!channel) return reply.code(404).send({ error: 'Not found' });
    try {
      const token = await secrets.get(channel.secretRef);
      const res = await (deps.oauthFetch ?? fetch)(`https://api.telegram.org/bot${token}/getMe`, {
        signal: AbortSignal.timeout(5000),
      });
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        result?: { username?: string; can_join_groups?: boolean; can_read_all_group_messages?: boolean };
      };
      if (!body.ok || !body.result) {
        return reply.code(502).send({ error: "Telegram didn't answer for this bot — try again." });
      }
      return {
        username: body.result.username,
        canJoinGroups: !!body.result.can_join_groups,
        // false = privacy mode ON (the usual "bot ignores the group" cause).
        canReadAllGroupMessages: !!body.result.can_read_all_group_messages,
      };
    } catch {
      return reply.code(502).send({ error: "Couldn't reach Telegram — try again." });
    }
  });

  /**
   * Group rooms the gateway has SEEN — for binding one in 'room' mode. A
   * group session exists once any admitted member has spoken in the room
   * (members-only default lets their messages through), so the flow is: add
   * the bot to the group, say anything in it, then pick it here.
   */
  app.get<{ Params: { id: string } }>('/v1/agents/:id/group-chats', async (req, reply) => {
    const agent = ownedAgent(req, req.params.id);
    if (!agent) return reply.code(404).send({ error: 'Not found' }); // foreign/missing: no existence leak
    if (!agent.runtimeRef || agent.state !== 'RUNNING') {
      return reply.code(409).send({ error: 'Start the agent to look for its group chats.' });
    }
    const res = await providerFor(agent.hostId).exec(agent.runtimeRef, [
      'sessions', 'list', '--agent', agent.slug, '--json',
    ]);
    if (res.code !== 0) return reply.code(502).send({ error: "The gateway didn't answer." });
    const rooms: Array<{ id: string; key: string }> = [];
    try {
      const sessions: Array<{ key?: string }> = JSON.parse(res.stdout).sessions ?? [];
      for (const s of sessions) {
        const m = /(?:^|:)group[:_](-?\d{1,20})/.exec(s.key ?? '');
        if (m && !rooms.some((r) => r.id === m[1])) rooms.push({ id: m[1]!, key: s.key! });
      }
    } catch {
      /* unparsable list → no rooms */
    }
    return { rooms };
  });

  // ---- the bot census and token reveals -------------------------------------
  /**
   * One bot's token, from the inventory — including the ones with no agent to
   * reveal them from: a spare in the pool, an orphaned token, a bot whose agent
   * is archived. Machine owner only, one bot per request, and logged: there is
   * deliberately no "reveal all".
   */
  app.get<{ Params: { username: string } }>('/v1/bots/:username/token', async (req, reply) => {
    if (!ownsLocalHost(req)) return reply.code(403).send({ error: MACHINE_OWNER_ONLY });
    const username = req.params.username.replace(/^@/, '').toLowerCase();
    const row = botSecretRefs().get(username);
    if (!row) return reply.code(404).send({ error: `This server holds no token for @${username}.` });
    // The machine owner's reveal reaches the HOUSE's bots and their own — not
    // another person's pasted bot or private spare (2026-09-25).
    if (row.ownerId && row.ownerId !== ownerIdOf(req)) return reply.code(403).send({ error: `@${username} belongs to another person on this machine; its token is theirs to see.` });
    const token = await secrets.get(row.secretRef).catch(() => undefined);
    if (!token) return reply.code(409).send({ error: 'The stored token is missing.' });
    const current = botSecretRefs().get(username);
    if (current?.secretRef !== row.secretRef || current.ownerId !== row.ownerId || !ownsLocalHost(req)) {
      return reply.code(409).send({ error: 'The credential owner changed. Refresh the inventory.' });
    }
    app.log.warn({ username, where: row.where, ownerId: ownerIdOf(req) }, 'telegram.bot_token_revealed');
    return { username, where: row.where, token };
  });

  /**
   * Bot inventory — every Telegram bot this installation holds a token for,
   * with a LIVE getMe verdict. Built for the BotFather ~40-bots-per-account
   * ceiling: diffing /mybots against this list is how stale mints are found
   * (an owner hit the cap with 5 unaccounted bots, 2026-09-05). Host-owner
   * gated: it decrypts every bot token to ask Telegram about it.
   */
  app.get('/v1/bot-inventory', async (req, reply) => {
    if (!ownsLocalHost(req)) return reply.code(403).send({ error: MACHINE_OWNER_ONLY });
    const botFetch = deps.oauthFetch ?? fetch;
    const rows = botSecretRefs();
    const out: Array<Record<string, unknown>> = [];
    // getMe each bot CONCURRENTLY (bounded): serial × 6s timeout could stall
    // this admin request for minutes with a slow Telegram and ~40 bots
    // (audit 2026-09-06). A verdict per bot: ✅ alive / ❌ dead / ❓ unknown.
    const entries = [...rows.entries()].sort(([a], [b]) => a.localeCompare(b));
    const probe = async ([username, r]: [string, typeof rows extends Map<string, infer V> ? V : never]) => {
      let alive: boolean | undefined;
      let displayName: string | undefined;
      let tokenMissing = false;
      let tokenUnreadable = false;
      // Absent is not the same as not read: a read that failed (the store
      // busy, a file it could not open, a secret key that changed) offered
      // to Remove the spare, which scrubs a token that is there.
      const token = await secrets.get(r.secretRef).catch((err: unknown) => {
        if (err instanceof SecretNotFoundError) tokenMissing = true; else tokenUnreadable = true;
        return null;
      });
      if (token) {
        try {
          const res = await botFetch(`https://api.telegram.org/bot${token}/getMe`, { signal: AbortSignal.timeout(6000) });
          const b = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: { first_name?: string } };
          // Dead only on Telegram's own "no": a rate limit or an outage page
          // marked every bot dead at once (HB-1261). Unknown otherwise.
          alive = b.ok === true ? true : telegramRefusedToken(res.status, b) ? false : undefined;
          displayName = b.ok === true ? b.result?.first_name : undefined;
        } catch { alive = undefined; /* Telegram unreachable ≠ bot dead */ }
      } else if (!tokenUnreadable) {
        // No token here to ask Telegram with: not Telegram's "no", which it
        // was said to be ("Telegram rejects this token"), and nothing to
        // judge the bot by (HB-1384). The page says how to put it back.
        tokenMissing = true;
      }
      return { username, ...r, secretRef: undefined, alive, displayName, ...(tokenMissing ? { tokenMissing } : {}), ...(tokenUnreadable ? { tokenUnreadable } : {}) };
    };
    for (let i = 0; i < entries.length; i += 8) {
      out.push(...(await Promise.all(entries.slice(i, i + 8).map(probe))));
    }
    return { bots: out };
  });

  // Owner-facing reveal of the agent's bot token — for recycling a hand-made
  // bot into a new agent after deleting this one. Owner-authed like all /v1.
  app.get<{ Params: { id: string } }>('/v1/agents/:id/bot-token', async (req, reply) => {
    const credential = () => {
      const current = ownedAgent(req, req.params.id);
      if (!current) { reply.code(404).send({ error: 'Not found' }); return; }
      if (ctx.movedAway(current, reply)) return;
      const held = ctx.channels.bots.telegramCredential(current);
      if (!held) { reply.code(404).send({ error: 'Not found' }); return; }
      if (held.ownerId !== current.ownerId && !ownsLocalHost(req)) {
        reply.code(403).send({ error: "This is a shared house bot, lent to this agent: only the machine's owner can see its token." });
        return;
      }
      return held;
    };
    const initial = credential();
    if (!initial) return reply;
    const { channel } = initial;
    const token = await secrets.get(channel.secretRef);
    // A move or ownership change may have completed while the vault answered.
    const current = credential();
    if (!current) return reply;
    if (current.channel.id !== channel.id || current.channel.secretRef !== channel.secretRef) return reply.code(409).send({ error: 'The bot changed. Refresh its card.' });
    app.log.warn({ agentId: channel.agentId, username: channel.accountId, ownerId: ownerIdOf(req) }, 'telegram.bot_token_revealed');
    return {
      accountId: channel.accountId,
      botToken: token,
      // Pool bots recycle automatically on delete; manual bots don't — the
      // app uses this to tell the owner which kind they're looking at.
      pooled: current.pooled,
    };
  });

  // ---- the account's own chat identities and choices ----------------------
  /**
   * Unlink the account's Telegram identity. Existing memberships keep working
   * (they carry their own binding); this only stops FUTURE agents from
   * auto-admitting that Telegram user — e.g. after handing a phone number on.
   * The store records the ids let go, so the owner seats still bound to them
   * are not inferred back as "known" (A069): a removal from an existing agent
   * is the member list's job.
   */
  app.delete('/v1/account/telegram', async (req) => {
    store.setAccountTelegram(ownerIdOf(req), null);
    return { unlinked: true };
  });
  /** A person's own preferences (Settings → Messaging → Telegram: own bots only). Each key optional; the answer is the whole set. */
  app.patch('/v1/account/prefs', async (req, reply) => {
    const parsed = z.object({ ownBotsOnly: z.boolean().optional() }).strict().safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: zodMessage(parsed.error) });
    const me = ownerIdOf(req);
    if (parsed.data.ownBotsOnly !== undefined) store.setOwnerPref(me, 'ownBotsOnly', parsed.data.ownBotsOnly ? '1' : null);
    return { prefs: store.ownerPrefs(me), availableBots: deps.channel.pool.availableCount(me, store.ownerPrefs(me).ownBotsOnly) };
  });
  /**
   * Forget the caller's Discord identity on every agent: the next bot asks
   * again ("That's me"), each agent's approval scrubbed from its volume first
   * (the members service's: roster.ts forgetDiscord). The route words what
   * it came to.
   */
  app.delete('/v1/account/discord', async (req, reply) => {
    const { agents: n, failed, volumeGone, busy } = await ctx.members.roster.forgetDiscord(ownerIdOf(req));
    if (busy.length && !failed.length && !volumeGone.length) {
      return reply.code(409).send({
        unlinked: false, agents: n, failed: busy, busy,
        error: `Your Discord could not be removed from ${busy.join(', ')} yet: ${busy.length === 1 ? 'it is' : 'they are'} busy with another change (a move or a rebuild). Unlink again in a moment${n ? `; ${n === 1 ? 'one other has' : `${n} others have`} forgotten it` : ''}.`,
      });
    }
    if (failed.length || volumeGone.length) {
      const gone = volumeGone.length
        ? `${volumeGone.join(', ')}: ${volumeGone.length === 1 ? 'its stored files are' : 'their stored files are'} not on ${volumeGone.length === 1 ? 'its' : 'their'} machine (the volume is gone), so there is nothing to remove it from. Unlink again once the files are back or after a rebuild, or delete ${volumeGone.length === 1 ? 'that agent' : 'those agents'}.`
        : '';
      // A busy one is named as busy, not as a machine asleep (HB-1090).
      const busyToo = busy.length
        ? ` ${busy.join(', ')} ${busy.length === 1 ? 'is' : 'are'} busy with another change (a move or a rebuild) and still ${busy.length === 1 ? 'knows' : 'know'} it: unlink again in a moment.`
        : '';
      return reply.code(failed.length ? 502 : 409).send({
        unlinked: false, agents: n, failed: [...failed, ...busy, ...volumeGone], ...(volumeGone.length ? { volumeGone } : {}), ...(busy.length ? { busy } : {}),
        error: (!failed.length ? `Your Discord could not be removed from ${gone}${n ? ` ${n === 1 ? 'One other has' : `${n} others have`} forgotten it.` : ''}` :
          `Your Discord could not be removed from ${failed.join(', ')} — is the machine it runs on awake? ` +
          `${failed.length === 1 ? 'That agent' : 'Those agents'} still ${failed.length === 1 ? 'knows' : 'know'} it` +
          `${n ? `; ${n === 1 ? 'one other has' : `${n} others have`} forgotten it` : ''}. Unlink again when ${failed.length === 1 ? 'it is' : 'they are'} reachable.${gone ? ` Nor from ${gone}` : ''}`) + busyToo,
      });
    }
    return { unlinked: true, agents: n };
  });

  // ---- pairing: who is knocking, and who may --------------------------------
  // The agent's Telegram deep link as a scannable QR — the invite dialog shows
  // it so an off-tailnet invitee can join by pointing their camera at the
  // owner's screen instead of retyping a link.
  app.get<{ Params: { id: string } }>('/v1/agents/:id/qr.svg', async (req, reply) => {
    const agent = ownedAgent(req, req.params.id);
    const channel = agent && store.getChannelForAgent(agent.id);
    if (!channel?.deepLink) return reply.code(404).send({ error: 'Not found' });
    const svg = await QRCode.toString(channel.deepLink, {
      type: 'svg',
      margin: 1,
      errorCorrectionLevel: 'M',
    });
    if (!ctx.ownedAgent(req, req.params.id)) return reply.code(404).send({ error: 'Not found' });
    return reply.type('image/svg+xml').send(svg);
  });

  // Preserve the single-invite response for clients that already know it.
  function knockInvitee(agentId: string, knock: Knock) {
    const choices = waitingInvitees(store, agentId, knock.kind, knock.id)
      .map(member => ({ userId: member.userId, name: member.displayName, generation: member.generation, handle: member.handle }));
    return choices.length > 1 ? { invitees: choices } : { invitee: choices[0] };
  }

  // Pending pairing requests on a live agent — the app renders these as
  // "someone wants to talk to <agent>" cards for the owner to approve.
  app.get<{ Params: { id: string } }>('/v1/agents/:id/pairing', async (req, reply) => {
    const agent = ownedAgent(req, req.params.id);
    if (!agent?.runtimeRef || !store.listChannelsForAgent(agent.id).length) return reply.code(404).send({ error: 'Not found' });
    if (agent.state !== 'RUNNING') return [];
    return (await cachedKnocks(agent)).map(k => ({ ...k, ...knockInvitee(agent.id, k) }));
  });

  // Every pending "wants to join" request across the caller's RUNNING agents,
  // flattened — one cheap call for the management bot to poll and push an
  // approval prompt, so the owner never has to open the web UI to notice one.
  app.get('/v1/pending', async (req) => {
    const mine = store
      .listAgents(ownerIdOf(req))
      .filter((a) => a.state === 'RUNNING' && a.runtimeRef && store.listChannelsForAgent(a.id).length);
    // Each agent's knocks from the half-minute cache the per-agent route keeps
    // (approve and deny clear it), six reads at a time: every poll was a docker
    // exec per agent, all at once (HB-0058).
    const perAgent = await sixAtATime(
      mine, async (a) => {
        try {
          const reqs = await cachedKnocks(a);
          return reqs.map((r) => ({
            agentId: a.id,
            agentName: a.name,
            kind: r.kind,
            code: r.code,
            channelUserId: r.id,
            ...knockInvitee(a.id, r),
            // Kept for the Telegram management bot, which reads this name.
            ...(r.kind === 'telegram' ? { telegramId: r.id } : {}),
            username: r.meta?.username,
            firstName: r.meta?.firstName,
            lastName: r.meta?.lastName,
          }));
        } catch {
          return []; // an unreachable agent shouldn't sink the whole list
        }
      },
    );
    return perAgent.flatMap((rows, i) => rows.length && ctx.ownedAgent(req, mine[i]!.id) ? rows : []);
  });

  /** Let a pending request in (pairingChanges.ts approve): the route asks whose agent it is and reads the body. */
  app.post<{ Params: { id: string }; Body: { code?: string } }>(
    '/v1/agents/:id/pairing/approve',
    async (req, reply) => {
      const agent = ownedAgent(req, req.params.id);
      if (!agent?.runtimeRef) return reply.code(404).send({ error: 'Not found' });
      const sent = ApprovePairing.safeParse(req.body ?? {});
      // “That's me” authorizes this person's recovery destination as well as their chat seat.
      if (sent.success && sent.data.asSelf && sent.data.kind !== 'slack') {
        if (internalPrincipal(req)) return reply.code(403).send({ error: 'Sign in to your own account to link its recovery destination.' });
        if (isPublic(req)) {
          if (!gate) return reply.code(403).send({ error: 'Not at the public address.' });
          const refusal = gate.stepUpRefusal(req);
          if (refusal) return reply.code(refusal.code).send(refusal.body);
        }
      }
      const ask = sent.success ? sent.data : { refusal: zodMessage(sent.error) };
      const done = await pairing.approve({ ...agent, runtimeRef: agent.runtimeRef }, ask, () => ownedAgent(req, agent.id));
      return reply.code(done.status).send(done.body);
    },
  );

  // Turn a pending request away. OpenClaw has no deny verb, so this is a file
  // surgery on the pairing store (see denyPairing) — and it's "not now", not a
  // ban: they can ask again by messaging the bot.
  app.post<{ Params: { id: string }; Body: { code?: string } }>(
    '/v1/agents/:id/pairing/deny',
    async (req, reply) => {
      const agent = ownedAgent(req, req.params.id);
      const sent = DenyPairing.safeParse(req.body ?? {});
      if (!sent.success) return reply.code(400).send({ error: zodMessage(sent.error) });
      const code = sent.data.code;
      let kind: Awaited<ReturnType<typeof kindForCode>>;
      try { kind = agent ? await kindForCode(agent, sent.data.kind, code) : 'telegram'; } catch (err) {
        if (err instanceof AdmitError) return reply.code(err.status).send({ error: err.userMessage });
        throw err;
      }
      if (!kind) return reply.code(400).send({ error: 'Unknown channel.' });
      const channel = agent && store.getChannelForAgent(agent.id, kind);
      if (!agent?.runtimeRef || !channel) return reply.code(404).send({ error: 'Not found' });
      if (!code) return reply.code(400).send({ error: 'code required' });
      try {
        forgetKnocks(agent.id);
        const out = await denyPairing(
          { store, provider: providerFor(agent.hostId), log: trace(agent.id) },
          { agentId: agent.id, runtimeRef: agent.runtimeRef, code, kind },
        );
        return out;
      } catch (err) {
        if (err instanceof AdmitError) return reply.code(err.status).send({ error: err.userMessage });
        throw err;
      } finally {
        // Again once the store has changed: a dashboard's read made during the turn-away saw the request still there,
        // and was kept for half a minute, so "Not now" came back (HB-1302). Approve forgets in its finally too (HB-1309).
        forgetKnocks(agent.id);
      }
    },
  );

  /**
   * Change the bot an agent answers on, keeping the agent: a spare from the
   * pool, the farewell on the old bot first (botChanges.ts swapTelegram).
   */
  app.post<{ Params: { id: string } }>('/v1/agents/:id/channel/swap', async (req, reply) => {
    const agent = ownedAgent(req, req.params.id);
    if (!agent) return reply.code(404).send({ error: 'Not found' });
    const done = await changes.swapTelegram(agent);
    return reply.code(done.status).send(done.body);
  });

  /**
   * Who may reach this agent on a messaging app. Off (the default) means
   * invitees and people you already know; on restores the old behaviour where
   * anyone who finds the bot can knock and wait for you to approve. The
   * channels service's (pairingChanges.ts setAllowKnocks).
   */
  app.post<{ Params: { id: string } }>('/v1/agents/:id/allow-knocks', async (req, reply) => {
    const agent = ownedAgent(req, req.params.id);
    if (!agent) return reply.code(404).send({ error: 'Not found' });
    const parsed = z.object({ on: z.boolean() }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: zodMessage(parsed.error) });
    const done = await pairing.setAllowKnocks(agent, parsed.data.on);
    return reply.code(done.status).send(done.body);
  });

  /**
   * Point this agent's bot at the agent's current name, on demand.
   *
   * The automatic paths cover pool bots (renamed on lease, re-applied on
   * rebuild, retried by the sweep). Nothing covers a bot the OWNER minted or
   * adopted — deliberately, since renaming someone's own bot unasked is not
   * ours to do. Asking is exactly what makes it fine, which is what this is.
   * It also answers honestly when Telegram refuses: its rename quota is hours
   * long, and "nothing happened" is a bad answer to a button press.
   */
  app.post<{ Params: { id: string }; Body: { kind?: string } }>('/v1/agents/:id/bot-name/sync', async (req, reply) => {
    const agent = ownedAgent(req, req.params.id);
    if (!agent) return reply.code(404).send({ error: 'Not found' });
    const wanted = pairingKind(req.body?.kind);
    if (!wanted) return reply.code(400).send({ error: 'Choose telegram, discord or slack for bot-name sync.' });
    if (wanted !== 'telegram') {
      const other = store.getChannelForAgent(agent.id, wanted);
      if (!other) return reply.code(409).send({ error: `This agent has no ${wanted} bot yet.` });
      const res = await renameChannelBot(agent, other, agent.name);
      return res.ok ? { ok: true, name: res.name } : { ok: false, name: agent.name, error: res.error };
    }
    const chan = store.getChannelForAgent(agent.id);
    if (!chan || chan.kind !== 'telegram') {
      return reply.code(409).send({ error: 'This agent has no Telegram bot yet.' });
    }
    // Document the change IN the chat — the label changing silently under the
    // members is the confusing part; a one-line DM from the bot is the record.
    // Best-effort, and only when the rename actually happened.
    const announce = () => {
      if (!agent.runtimeRef) return;
      void announceToMembers(
        { store, provider: providerFor(agent.hostId), log: trace(agent.id) },
        {
          agentId: agent.id, runtimeRef: agent.runtimeRef, accountId: chan.accountId,
          text: `🏷 This bot is now named “${agent.name}”. Same agent, same chat — only the display name changed.`,
        },
      ).catch(() => 0);
    };
    // The card's Sync button greys off this cache — a stale entry after a
    // successful rename would keep the button lit (or grey it wrongly).
    forgetBotName(agent.id);
    const pooled = deps.channel.pool.owns(chan.accountId);
    if (pooled) {
      await deps.channel.syncDisplayName?.(chan.accountId, agent.name);
      const pending = deps.channel.pool.pendingName?.(chan.accountId);
      // Still parked = Telegram refused; the sweep will finish it.
      if (!pending) announce();
      return pending
        ? { ok: false, name: pending.name, retryAt: pending.retryAt }
        : { ok: true, name: agent.name };
    }
    // The owner's own bot: rename it directly, since nothing else ever will.
    try {
      const res = await setTelegramDisplayName(await secrets.get(chan.secretRef), agent.name, deps.oauthFetch);
      trace(agent.id)('channel.renamed', { name: agent.name, ...res, manual: true });
      if (res.ok) announce();
      return res.ok
        ? { ok: true, name: agent.name }
        : {
            ok: false,
            name: agent.name,
            error: res.error,
            ...(res.retryAfter ? { retryAt: new Date(Date.now() + res.retryAfter * 1000).toISOString() } : {}),
          };
    } catch (err) {
      return reply.code(502).send({ error: `Couldn't reach Telegram: ${String(err)}` });
    }
  });
}

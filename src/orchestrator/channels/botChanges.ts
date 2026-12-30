import { telegramPoolAllowsSetup } from '../../channels/telegramSpare.js';
import { randomUUID } from 'node:crypto';
import { ChannelSetupRequired, type ProvisionedChannel } from '../../channels/channel.js';
import type { CompositeTelegramProvisioner } from '../../channels/composite.js';
import { ConnectorError, verifiedRoomSettings, type ConnectorKind } from '../../channels/connector.js';
import { InvalidBotTokenError, telegramRefusedToken, verifyBotToken } from '../../channels/telegramManual.js';
import { pendingRebuildReply, type RebuildTiming } from '../../domain/rebuildPolicy.js';
import { filesMb } from '../../domain/filesLimit.js';
import { wearerViewer, wearerWords } from '../../domain/botWearer.js';
import type { Agent, Channel } from '../../domain/types.js';
import { CHANNEL_ACCOUNT } from '../../openclaw/configWriter.js';
import type { RuntimeProvider } from '../../providers/provider.js';
import type { SecretStore } from '../../secrets/secretStore.js';
import { holdChatSecret, retireChatSecrets, stageChatSecret, writeChatSecret, withSpareSecret } from '../../store/chatSecrets.js';
import { keyedLock } from '../../util/queues.js';
import { ChannelTakenError, type Store } from '../../store/store.js';
import { AgentBusyError, whileBusy } from '../coordination/busy.js';
import { agentWorkRefusal } from '../coordination/agentWork.js';
import { botElsewhere, botMayAnswerElsewhere, copyElsewhere, noteBotLeft, type OthersElsewhere } from '../coordination/dockerHold.js';
import { rethrowIfCrash } from '../coordination/operations.js';
import { stopAndConfirm } from '../coordination/quiesce.js';
import { leaveBotToCopy } from '../../channels/leaveBot.js';
import { claimFirstContact } from '../members/claim.js';
import { announceToMembers, scrubChannelAllowlist } from '../members/members.js';
import type { ChatBots } from './chatBots.js';
import { sameParkedApp, parkDiscordBot, restoreOnly, stageDiscordPark, type DiscordBotRow } from './discordPool.js';

/**
 * The bot changes (HB-1621): what changes an agent's chat apps in more than
 * one step, as operations of the channels service: a Telegram bot added to
 * an agent or taken away; the agent moved onto another Telegram bot, or onto
 * a parked Slack app or Discord bot; a Slack app or Discord bot connected,
 * pointed at its rooms, or taken away (docs/channels-slack-discord-design.md);
 * and a connected channel asked about again, from its stored token.
 *
 * Each runs under the agent's reservation (`whileBusy`) where its steps did
 * in the route, judged again once that is held, and answers what the route
 * sends as it is (`ChangeAnswer`): a route asks who the caller is and reads
 * the body, then hands both here. Nothing here knows about HTTP. No state of
 * its own: the bots' (`ChatBots`) is used through its functions.
 */
export interface BotChanges {
  /** A Telegram bot for an agent without one: from the pool, or the token pasted (`token`, '' for none). */
  addTelegram(agent: Agent, ask: { token: string }, caller: ChangeCaller): Promise<ChangeAnswer>;
  /** Take the agent's Telegram bot away: stopped first, the bot back to the pool, the agent web-only, rebuilt. */
  removeTelegram(agent: Agent): Promise<ChangeAnswer>;
  /** Another Telegram bot from the pool, the same agent: farewell on the old bot, stop, old bot back, row swapped, rebuild. */
  swapTelegram(agent: Agent): Promise<ChangeAnswer>;
  /** A parked Slack app or Discord bot in place of the agent's (`pooled`: a parked bot's id, or 'first'). */
  swapApp(agent: Agent, kind: string, ask: { pooled: string }, caller: ChangeCaller): Promise<ChangeAnswer>;
  /**
   * A Slack app or Discord bot connected: its fields pasted, or a parked one
   * (`pooled` among them: its id, or 'first'). `refusal`: the body was not of
   * its shape, refused in its turn with the route's words for it. A pasted
   * bot that someone else parked is refused unless the machine owner asks (HB-1747).
   */
  connectApp(agent: Agent, kind: string, ask: { fields: Record<string, string> } | { refusal: string }, caller: ChangeCaller): Promise<ChangeAnswer>;
  /** Where a Slack app or Discord bot answers besides DMs: off, every server/channel it is in, or one by its id. */
  setAppRooms(agent: Agent, kind: string, ask: { mode: unknown; roomId: unknown }): Promise<ChangeAnswer>;
  /** Take a Slack app or Discord bot away: stopped first, its people told, the bot parked for the next agent. */
  removeApp(agent: Agent, kind: string): Promise<ChangeAnswer>;
  /**
   * A connected channel asked about again, from its stored token (no token
   * pasted, none answered): Telegram's getMe, or the app's own check. One at
   * a time per agent (the bots' `startRecheck`).
   */
  recheck(agent: Agent, kind: string): Promise<ChangeAnswer>;
  /** A Slack or Discord channel as the app shows it. */
  publicChannel(c: Channel): Record<string, unknown>;
  /**
   * A Telegram bot in the same shape as a Slack/Discord one, so the app draws
   * every channel from one card.
   */
  publicTelegramChannel(agent: Agent, c: Channel): Promise<Record<string, unknown>>;
  /** The people linked to an agent on one channel kind: who the agent answers there. */
  peopleOn(agent: Agent, kind: Channel['kind']): Array<{ userId: string; role: string; displayName?: string; you: boolean }>;
  /**
   * An archive's Discord and Slack bots, like Telegram's: the bot is parked
   * (kept for this agent, so a restore takes it back unless somebody used it
   * meanwhile) and the people on it are told. Slack's tokens are the owner's
   * app: left as is. Part of the archive's finish (archive.ts), so the finish
   * after a restart does it too (audit #093); a row already parked is gone.
   * registerRoutes held it until HB-1619. Kept for the agent's restore alone,
   * and its people not told, while a downloaded copy or its other Docker may
   * answer on it (HB-1766): `elsewhere`, as the archive's stop recorded it
   * (archive.ts), or judged again when it recorded none.
   */
  parkArchivedChannels(agent: Agent, elsewhere?: OthersElsewhere): Promise<void>;
}

/** What a change answers: the status and the body, sent as they are. */
export type ChangeAnswer = { status: number; body: Record<string, unknown> };

/** Who asks for a change: the route's (its request). */
export interface ChangeCaller {
  /** The caller's account. */
  me: string;
  /** Too many tokens refused lately (the sign-in throttle, src/api/signIn/auth.ts): a pasted one is not checked. */
  throttled(): boolean;
  /** A pasted token the platform refused: counted like a wrong password. */
  refused(): void;
  /** Is the caller the account that set this machine up (the image controls are theirs)? */
  ownsMachine(): boolean;
}

/** What the bot changes need from the process they run in. Functions only, so a test hands them fakes. */
export interface BotChangesDeps {
  store: Store;
  /** The stored tokens. */
  secrets: Pick<SecretStore, 'get' | 'put' | 'delete'>;
  /** The runtime provider of a host (this machine, or a runner). Throws on an unknown host. */
  providerFor: (hostId: string) => RuntimeProvider;
  /** A line to the log AND to the agent's timeline: `trace(agent.id)` gives the function that takes the event and its detail. */
  trace: (agentId?: string) => (event: string, detail: Record<string, unknown>) => void;
  /** Telegram's provisioner: the pool a bot is leased from and goes back to. */
  channel: Pick<CompositeTelegramProvisioner, 'kind' | 'pool' | 'provision' | 'release' | 'submitToken' | 'discardPending' | 'consumeSubmission' | 'syncDisplayName'>;
  /** Is an archive of this agent under way (the agent lifecycle's)? */
  isArchiving: (agentId: string) => boolean;
  /** Deleted or being deleted (the routes' agentGone): nothing more is stored for it. */
  agentGone: (agentId: string) => boolean;
  /**
   * The rebuild queue's (lifecycle/rebuildQueue.ts, handed in where the
   * services are built): a change only a new container picks up, now or at
   * its next start; and a rebuild now.
   */
  rebuildOrOwe: (was: Agent, opts?: { handover?: boolean }) => RebuildTiming;
  kickRebuild: (agentId: string, opts?: { checkpoint?: boolean; recoverOn?: string; resume?: { opId: string; was: Agent } }) => boolean;
  /** Telegram's Bot API, as the routes hand it in (the global fetch without one; a test's stand-in with one). */
  telegramFetch?: typeof fetch;
  /** Lines to the process's log only (Fastify's). */
  warn: (detail: Record<string, unknown>, msg: string) => void;
  error: (detail: Record<string, unknown>, msg: string) => void;
}

/** What becomes of a Telegram bot taken off an agent while something elsewhere may be answering on it (`botElsewhere`): the answer's `botLeft`, for a person to read. */
const leftWords = (bot: string, left: Exclude<OthersElsewhere, false>): string => left === 'held'
  ? `@${bot} was not put back in its pool: its container may still answer on it from the other Docker. Stop it there (docker --context <it> stop <its container>) before giving the bot to another agent, with its token from @BotFather.`
  : `@${bot} was left to the downloaded copy, which may be answering on it: it was not put back in its pool, and nobody on it was told. If no copy uses it, add it again with its token from @BotFather.`;

/** A queued bot name as the card reads it (`name`, `retryAt`), or undefined (a Telegram card's too). */
export const queuedName = (v: unknown): { name: string; retryAt?: string } | undefined => {
  const p = v as { name?: unknown; retryAt?: unknown } | undefined;
  return p && typeof p.name === 'string' && p.name ? { name: p.name, ...(typeof p.retryAt === 'string' ? { retryAt: p.retryAt } : {}) } : undefined;
};

/** The words for a getMe that did not answer properly. */
export const telegramUnanswered = (status: number): string =>
  `Telegram did not answer properly just now (${status === 429 ? 'too many requests' : `HTTP ${status}`}), so the bot was not checked. Try again in a minute.`;

const answer = (status: number, body: Record<string, unknown>): ChangeAnswer => ({ status, body });
const refuse = (status: number, error: string): ChangeAnswer => ({ status, body: { error } });
/** The agent deleted meanwhile (AGENT_GONE in src/api/routeContext.ts; test/channelChanges.test.ts holds them equal). */
export const AGENT_GONE = 'It was deleted.';
/** A pasted token not checked: too many refused lately (TOKEN_CHECK_THROTTLED in src/api/routeContext.ts; test/channelChanges.test.ts holds them equal). */
export const TOKEN_CHECK_THROTTLED = 'Too many token checks — wait a few minutes and try again.';
/** A pick of a spare kept for an archived agent a copy of which may answer on it (restoreOnly, HB-1766). */
export const KEPT_FOR_RESTORE = 'That bot is kept for an archived agent that may still answer on it elsewhere (a downloaded copy, or its other Docker): only that agent takes it back, when it is restored. Pick or paste another.';

export function createBotChanges(deps: BotChangesDeps, bots: ChatBots): BotChanges {
  const { store, secrets, providerFor, trace, isArchiving, agentGone, rebuildOrOwe, kickRebuild } = deps;
  const { connectorFor, imageChannelsFor, renameChannelBot, dmChannelPeople, parkedBotToTake, stopForBotHandover, forgetBotName } = bots;
  const { priorChatIdsOf, owedAfterHandover, noteHandoverStop, botDisplayNameFor, rememberBotName, startRecheck } = bots;
  /** The words of a change refused while the agent is held, or being archived (`isBusy`), as the routes word it. */
  const BUSY = 'It is busy with another change — try again in a moment.';

  // Manual provisioning keys the token by handle. Hold it through insertion and any give-back.
  const pastedBotTurns = keyedLock({ name: 'pastedBotTurns' });

  const refuseAgentWork = (agent: Agent, checks: { isArchiving?: BotChangesDeps['isArchiving']; busyMessage?: string; operationOnly?: boolean }, requesterId = agent.ownerId): ChangeAnswer | undefined => {
    const block = agentWorkRefusal(agent.id, { ...checks, store, requesterId, ownerRequired: true });
    return block && answer(409, { error: block.message, ...(block.operation && { operation: block.operation }) });
  };

  /** What a reused Discord bot or Slack app tells the people it served before: the seam, in their DMs. */
  const reassignedNote = (agentName: string) =>
    `— this bot is now “${agentName}” —\n\nIt has been reassigned to a different agent. Anything above this line was a previous agent and no longer applies.`;
  const publicChannel = (c: Channel) => {
    const st = (c.settings ?? {}) as Record<string, unknown>;
    return {
      kind: c.kind,
      accountId: c.accountId,
      deepLink: c.deepLink,
      displayName: typeof st.displayName === 'string' ? st.displayName : undefined,
      addToServerUrl: typeof st.addToServerUrl === 'string' ? st.addToServerUrl : undefined,
      warnings: Array.isArray(st.warnings) ? st.warnings : [],
      rooms: (st.rooms as unknown) ?? { mode: 'off' },
      /** Discord: the servers the bot is in (id + name), from the last check; Slack: the workspace. */
      servers: Array.isArray(st.servers) ? (st.servers as Array<{ id: string; name: string }>).filter((g) => g && typeof g.id === 'string').map((g) => ({ id: g.id, name: String(g.name ?? '') })) : [],
      botName: typeof st.botName === 'string' ? st.botName : undefined,
      team: typeof st.team === 'string' ? st.team : undefined,
      checkedAt: typeof st.checkedAt === 'string' ? st.checkedAt : undefined,
      createdAt: c.createdAt,
      /** A new bot name the platform has not taken yet, and when it is tried again: the card's "Rename queued" (HB-1040). */
      pendingName: queuedName(st.pendingName),
      /** The biggest file it sends on this app now, in MB: the machine's setting, the agent's own, the app's limit. */
      filesMb: c.kind === 'telegram' || c.kind === 'discord' || c.kind === 'slack' ? filesMb(c.kind, store.getAgent(c.agentId)?.filesMaxMb) : undefined,
    };
  };
  /**
   * A Telegram bot in the same shape as a Slack/Discord one, so the app draws
   * every channel from one card: the bot's display name (cached getMe), the
   * group setting as `rooms`, what the last check found, and whether the pool
   * owns it (a swap is offered for a pool bot).
   */
  const publicTelegramChannel = async (agent: Agent, c: Channel) => {
    const st = (c.settings ?? {}) as Record<string, unknown>;
    const botName = (await botDisplayNameFor(agent.id, c.secretRef).catch(() => undefined)) ?? (typeof st.botName === 'string' ? st.botName : undefined);
    const ga = agent.groupAccess ?? { mode: 'members' as const };
    return {
      kind: 'telegram' as const,
      accountId: c.accountId,
      deepLink: c.deepLink,
      displayName: botName ? `${botName} (@${c.accountId})` : `@${c.accountId}`,
      botName,
      warnings: Array.isArray(st.warnings) ? st.warnings : [],
      rooms: ga.mode === 'room' ? { mode: 'room', roomId: ga.roomId } : { mode: ga.mode },
      checkedAt: typeof st.checkedAt === 'string' ? st.checkedAt : undefined,
      pooled: deps.channel.pool.owns?.(c.accountId) ?? false,
      richMessages: agent.richMessages !== false,
      createdAt: c.createdAt,
      /** As on the other cards: the card said Telegram's 50 MB whatever the agent's cap (HB-1036). */
      filesMb: filesMb('telegram', agent.filesMaxMb),
      /** A pool bot's new name Telegram has not taken yet, from the pool (HB-1040). */
      pendingName: queuedName((deps.channel.pool as { pendingName?: (u: string) => unknown }).pendingName?.(c.accountId)),
    };
  };

  // ---- an agent's Telegram bot ---------------------------------------------
  // Telegram is optional. Add a bot to a web-only agent (from the pool, or a
  // pasted BotFather token), or take one away (the bot goes back to the pool,
  // members get a goodbye). Either way the agent rebuilds with the new config;
  // its memory is untouched.
  const addTelegram = async (agent: Agent, ask: { token: string }, caller: ChangeCaller): Promise<ChangeAnswer> => {
    if (store.getChannelForAgent(agent.id)) return refuse(409, 'It already has a Telegram bot.');
    if (!agent.runtimeRef || (agent.state !== 'RUNNING' && agent.state !== 'STOPPED')) {
      return refuse(409, `Wait until it is running (it is ${agent.state.toLowerCase()}).`);
    }
    const busy = refuseAgentWork(agent, { isArchiving, busyMessage: BUSY }, caller.me);
    if (busy) return busy;
    const token = ask.token;
    let username: string | undefined;
    if (token) {
      if (caller.throttled()) return refuse(429, TOKEN_CHECK_THROTTLED);
      // Every check before the token is held: one refused here is never
      // written to disk (telegram/pending/<id>), where it outlived the refusal.
      try { username = await verifyBotToken(token, deps.telegramFetch ?? fetch); }
      catch (err) {
        if (err instanceof InvalidBotTokenError) { caller.refused(); return refuse(400, err.userMessage); }
        throw err;
      }
      const inUseBy = store.findAgentUsingAccount(username);
      if (inUseBy && inUseBy.id !== agent.id) {
        // Named to whom may see that agent: its owner, its members, the machine owner (wearerWords).
        return refuse(400, `That bot is already connected to ${wearerWords(inUseBy, wearerViewer(store, caller.me, caller.ownsMachine()))}. Each agent needs its own bot — create another with @BotFather.`);
      }
      // A spare bot's token pasted by hand went down the manual path and
      // left the pool row unleased; the next lease of that bot then failed
      // the agent it went to (2026-09-25). The pool is the way to it.
      if (deps.channel.pool.owns(username)) {
        return refuse(400, `@${username} is a spare bot in the pool. Leave the token box empty and the agent takes a spare — or remove it from the pool first.`);
      }
    }

    // Checking a pasted token may wait on Telegram. Once checked, hold the agent from the
    // first write (or lease) through its channel insert. A competing archive or add cannot
    // take the agent while the pool is naming its bot.
    const changed = () => refuse(409, `It changed while its bot was being found (it is ${(store.getAgent(agent.id)?.state ?? 'deleted').toLowerCase()}); the bot was not connected.`);
    let result: ProvisionedChannel | ChangeAnswer;
    try {
      const attach = () => whileBusy(agent.id, 'telegram-attach', async () => {
        if (isArchiving(agent.id)) return refuse(409, BUSY);
        const now = store.getAgent(agent.id);
        if (now?.ownerId !== caller.me) return refuse(404, 'Not found');
        if (!now?.runtimeRef || (now.state !== 'RUNNING' && now.state !== 'STOPPED') || now.hostId !== agent.hostId || now.migratedTo) return changed();
        if (store.getChannelForAgent(agent.id)) return refuse(409, 'It already has a Telegram bot.');
        const refusal = refuseAgentWork(now, { operationOnly: true }, caller.me);
        if (refusal) return refusal;
        // Another agent's Add may have committed or parked this pasted handle while we waited.
        if (username && (store.findAgentUsingAccount(username) || deps.channel.pool.owns(username))) {
          return refuse(409, 'That bot was connected or parked meanwhile. Look again before adding it.');
        }
        let found: ProvisionedChannel;
        let submission: string | undefined;
        try {
          if (token) submission = (await deps.channel.submitToken(agent.id, token, username))?.submission;
          else await deps.channel.discardPending?.(agent.id);
          found = await deps.channel.provision({
            agentId: agent.id, agentName: now.name, slug: now.slug, ownerId: now.ownerId, skipPool: token ? true : undefined,
            stageSecret: (base, value) => stageChatSecret(store.rawDb(), secrets, base, value),
            ownBotsOnly: store.ownerPrefs(now.ownerId).ownBotsOnly,
          });
        } catch (err) {
          if (err instanceof ChannelSetupRequired) {
            return answer(409, { needsToken: true, error: 'No spare bots in the pool. Create one with @BotFather and paste its token.' });
          }
          if (submission) await deps.channel.consumeSubmission(agent.id, submission);
          throw err;
        }

        try {
          const pool = deps.channel.pool;
          // Read once after the provision's waits: an agent that changed hands meanwhile is not the caller's.
          const latest = store.getAgent(agent.id);
          const clash = store.findAgentUsingAccount(found.accountId);
          if (clash && clash.id !== agent.id) {
            // Only undo our lease. Releasing a pasted token could delete the other bot's key.
            if (pool?.owns(found.accountId)) pool.returnUnused?.(found.accountId, agent.id, found.secretRef);
            if (latest?.ownerId !== caller.me) return refuse(404, 'Not found');
            return refuse(409, `@${found.accountId} already belongs to ${wearerWords(clash, wearerViewer(store, caller.me, caller.ownsMachine()))}.`);
          }
          // Nothing polled it. Preserve its prior chats for the next lease and send no farewell.
          const giveBack = async (park: boolean) => {
            if (park && pool && !pool.owns(found.accountId)) {
              try { await pool.addToPool(found.accountId, await secrets.get(found.secretRef), agent.ownerId, { handoff: { agentId: agent.id, secretRef: found.secretRef } }); }
              catch (err) { trace(agent.id)('channel.recycle_failed', { error: String(err).slice(0, 200) }); }
            }
            if (pool?.returnUnused && pool.owns(found.accountId)) pool.returnUnused(found.accountId, agent.id, found.secretRef);
            else if (!found.manualWrite) {
              await deps.channel.release(found.accountId, { reason: 'swapped', agentId: agent.id, rowSecretRef: found.secretRef }).catch(() => {});
              retireChatSecrets(store.rawDb(), secrets, () => [found.secretRef]);
            }
          };
          if (latest?.ownerId !== caller.me) {
            if (!clash) await giveBack(false);
            return refuse(404, 'Not found');
          }
          if (!latest?.runtimeRef || (latest.state !== 'RUNNING' && latest.state !== 'STOPPED')) {
            await giveBack(true);
            return changed();
          }
          const has = store.getChannelForAgent(agent.id);
          if (has) {
            if (has.accountId.toLowerCase() !== found.accountId.toLowerCase()) await giveBack(false);
            return refuse(409, 'It already has a Telegram bot.');
          }
          if (pool?.list && pool.owns(found.accountId) && pool.list().find(b => b.username.toLowerCase() === found.accountId.toLowerCase())?.leasedTo !== agent.id) {
            await giveBack(false);
            return refuse(409, `@${found.accountId} went back to the pool while it was being connected; it was not connected. Try again.`);
          }
          try {
            store.transact(() => {
              if (!telegramPoolAllowsSetup(store.rawDb(), found.accountId, agent.id, found.secretRef, found.poolLease)) {
                throw new ChannelTakenError('telegram', found.accountId);
              }
              store.insertChannel({
                id: randomUUID(), agentId: agent.id, kind: deps.channel.kind, accountId: found.accountId,
                secretRef: found.secretRef, deepLink: found.deepLink, createdAt: new Date().toISOString(),
              });
            }, 'immediate');
          } catch (err) {
            // A losing insert must leave neither an unused lease nor a token with no row.
            const using = store.findAgentUsingAccount(found.accountId);
            if (!using) await giveBack(false);
            else if (using.id !== agent.id && pool?.owns(found.accountId)) pool.returnUnused?.(found.accountId, agent.id, found.secretRef);
            if (err instanceof ChannelTakenError) return refuse(409, `@${found.accountId} was just connected to another agent. Each agent needs its own bot.`);
            throw err;
          }
          return found;
        } finally { await found.manualWrite?.finish(); }
      });
      result = username ? await pastedBotTurns.run(username.toLowerCase(), attach) : await attach();
    } catch (err) {
      if (err instanceof AgentBusyError) return refuse(409, err.userMessage);
      throw err;
    }
    if ('status' in result) return result;
    store.setAgentWebOnly(agent.id, false);
    await deps.channel.syncDisplayName?.(result.accountId, agent.name).catch(() => {});

    // Pair once, not once per agent. A NEW agent is born knowing the owner's
    // Telegram (createAgentRecord seeds it); a bot added later to an existing
    // one skipped that, so the owner's first message hit a pairing code and a
    // "That's me / Let them in" card — on their own Hatchabot agent (a Mac,
    // 2026-09-21). Seed it here too, before the rebuild writes the allowlist.
    const known = store.knownChannelUserId(agent.ownerId);
    const seat = store.getMembership(agent.id, agent.ownerId);
    if (known && seat && !seat.channelUserId) store.bindMembershipChannelUser(agent.id, agent.ownerId, known);
    const ownerKnown = !!store.getMembership(agent.id, agent.ownerId)?.channelUserId;

    trace(agent.id)('channel.attached', { accountId: result.accountId, ownerKnown });
    const applied = rebuildOrOwe(store.getAgent(agent.id) ?? agent);
    // Nobody to seed — the owner has never used Telegram here. Watch for their
    // first message the way a brand-new agent does, rather than leaving it to a
    // card. (claimFirstContact waits out the rebuild that is starting now.)
    if (!ownerKnown && agent.runtimeRef) {
      void claimFirstContact(
        { store, provider: providerFor(agent.hostId), providerFor, log: trace(agent.id) },
        { agentId: agent.id, runtimeRef: agent.runtimeRef, accountId: result.accountId, forUserId: agent.ownerId, timeoutMs: 30 * 60_000, excludeIds: priorChatIdsOf(result.accountId) },
      ).catch((err) => deps.error({ err, agentId: agent.id }, 'owner claim after attach failed'));
    }
    return answer(202, { username: result.accountId, deepLink: result.deepLink, ownerKnown, ...pendingRebuildReply(applied) });
  };

  const removeTelegram = async (agent: Agent): Promise<ChangeAnswer> => {
    const row = store.getChannelForAgent(agent.id);
    if (!row) return refuse(404, 'It has no Telegram bot.');
    if (!agent.runtimeRef || (agent.state !== 'RUNNING' && agent.state !== 'STOPPED')) {
      return refuse(409, `Wait until it is running (it is ${agent.state.toLowerCase()}).`);
    }
    const busy = refuseAgentWork(agent, { isArchiving, busyMessage: BUSY });
    if (busy) return busy;
    // Same order as archive: stop polling BEFORE the token goes back to the
    // pool, or the next agent to lease it would fight this one for messages.
    // Under the lifecycle lock: a Start arriving between the stop and the
    // release brought the container back up on a token going back to the
    // pool (#10).
    const provider = providerFor(agent.hostId);
    let parked = false;
    let left: OthersElsewhere = false;
    let refused: string | undefined;
    try {
      refused = await whileBusy(agent.id, 'telegram-detach', async () => {
        const now = store.getAgent(agent.id);
        if (!now?.runtimeRef || (now.state !== 'RUNNING' && now.state !== 'STOPPED') || now.hostId !== agent.hostId) return BUSY;
        if (store.getChannelForAgent(agent.id)?.accountId !== row.accountId) return BUSY;
        left = botElsewhere(store, now);
        // Whatever the record says: a STOPPED row whose container still ran
        // (state drift) kept polling a token the pool then leased out (HB-0273).
        try { await stopAndConfirm(provider, now.runtimeRef); }
        catch (err) {
          rethrowIfCrash(err);
          trace(agent.id)('channel.stop_failed', { error: String(err).slice(0, 200) });
          return 'It did not stop, so its bot stays with it for now. Try again when its machine answers.';
        }
        if (now.state === 'RUNNING') { store.setAgentState(agent.id, 'STOPPED'); noteHandoverStop(agent.id); }
        // Its rebuild is owed from here, before its bot goes anywhere (chatBots.ts owedAfterHandover, HB-0830).
        owedAfterHandover(agent.id);
        const pool = deps.channel.pool;
        if (left) {
          // As Archive and Delete leave it: parked, the next agent here answered on it beside the copy, whose people were told it no longer replies (HB-2200).
          trace(agent.id)('bot.not_parked', { why: left });
          await leaveBotToCopy(deps.channel, row.accountId, agent.id, trace(agent.id), row.secretRef);
        } else {
          parked = pool?.owns(row.accountId) ?? false;
          if (pool && !parked) {
            try {
              await pool.addToPool(row.accountId, await secrets.get(row.secretRef), agent.ownerId, { handoff: { agentId: agent.id, secretRef: row.secretRef } });
              parked = true;
            } catch (err) { trace(agent.id)('channel.recycle_failed', { error: String(err).slice(0, 200) }); }
          }
          await deps.channel.release(row.accountId, { reason: 'detached', agentId: agent.id, rowSecretRef: row.secretRef });
        }
        retireChatSecrets(store.rawDb(), secrets, () => {
          const current = store.getChannelForAgent(agent.id);
          store.deleteChannelForAgent(agent.id);
          if (left) {
            if (pool.owns(row.accountId)) pool.markLeftToCopy(row.accountId, agent.id); // its retire failed
            noteBotLeft(store, now);
          }
          return [current?.secretRef];
        });
        forgetBotName(agent.id);
        store.expireInvitesFor(agent.id, 'agent-detached');
        store.setAgentPendingAction(agent.id, null);
        store.setAgentWebOnly(agent.id, true);
        trace(agent.id)('channel.detached', { accountId: row.accountId });
        return undefined;
      });
    } catch (err) {
      if (err instanceof AgentBusyError) return refuse(409, BUSY);
      throw err;
    }
    if (refused) return refuse(409, refused);
    await scrubChannelAllowlist(
      { store, provider, log: trace(agent.id) },
      { agentId: agent.id, runtimeRef: agent.runtimeRef, kind: 'telegram', accountId: row.accountId },
    ).catch(() => false);
    // `agent` as it was before the stop above: stopped by its owner, it stays so.
    const applied = rebuildOrOwe(agent, { handover: true });
    // `parked: false` is a token that could not be saved: a bot left elsewhere is said in its own words.
    return answer(202, { released: row.accountId, ...(left ? { botLeft: leftWords(row.accountId, left) } : { parked }), ...pendingRebuildReply(applied) });
  };

  // ---- Slack and Discord (docs/channels-slack-discord-design.md) ----------
  // Set up by pasting credentials from an app the owner made. Adding is
  // app-only (it carries secrets); each change rebuilds the agent, memory kept.
  const ROOM_ID: Record<ConnectorKind, RegExp> = { slack: /^[CG][A-Z0-9]{8,}$/, discord: /^\d{17,20}$/ };
  /** The people linked to an agent on one channel kind: who the agent answers there. */
  const peopleOn = (agent: Agent, kind: Channel['kind']) =>
    store.listMemberships(agent.id).filter((m) => m.status === 'active').flatMap((m) => {
      const id = kind === 'telegram' ? m.channelUserId : store.memberIdentities(agent.id, m.userId)[kind];
      return id ? [{ userId: m.userId, role: m.role, displayName: m.displayName, you: m.userId === agent.ownerId }] : [];
    });

  const connectApp = async (agent: Agent, kindAsked: string, ask: { fields: Record<string, string> } | { refusal: string }, caller: ChangeCaller): Promise<ChangeAnswer> => {
    const conn = connectorFor(kindAsked);
    if (!conn) return refuse(404, 'Unknown channel.');
    const kind = conn.kind;
    // The manager may have Discord (its pushes and its chat); Slack's websocket is not routed through its jail yet.
    if (agent.ops && kind !== 'discord') return refuse(409, `${conn.label} is not available for the Hatchabot agent yet.`);
    if (store.getChannelForAgent(agent.id, kind)) return refuse(409, `It already has ${conn.label}. Remove it first to connect a different app.`);
    if (!agent.runtimeRef || (agent.state !== 'RUNNING' && agent.state !== 'STOPPED')) {
      return refuse(409, `Wait until it is running (it is ${agent.state.toLowerCase()}).`);
    }
    const busy = refuseAgentWork(agent, { busyMessage: BUSY });
    if (busy) return busy;
    if (!(await imageChannelsFor(agent)).includes(kind)) {
      return answer(409, {
        needsImage: true,
        // Not "Promote": a pin of HATCHABOT_IMAGE refuses it (HB-1256); pinning this one agent never is.
        // Both are the machine owner's: anyone else is sent to them (review, N2).
        error: caller.ownsMachine()
          ? `This agent's base image can't do ${conn.label} yet. Rebuild it onto one that can: pick that Image in its Advanced tab, under Runtime, and press Pin & rebuild; or, unless HATCHABOT_IMAGE pins the fleet default, promote one (Settings → Advanced → Runtime images) and Rebuild. Then try again.`
          : `This agent's base image can't do ${conn.label} yet. Ask the machine's owner to rebuild it onto an image that can (or to promote one), then try again.`,
      });
    }
    if ('refusal' in ask) return refuse(400, ask.refusal);
    let body: Record<string, string> = ask.fields;
    // A parked bot (Settings → Messaging → Discord): its token comes from the pool, nothing is pasted.
    let pooled: DiscordBotRow | undefined;
    if (typeof body.pooled === 'string' && body.pooled) {
      pooled = parkedBotToTake(caller.me, body.pooled, kind);
      if (!pooled && keptForItsRestore(caller.me, body.pooled)) return refuse(409, KEPT_FOR_RESTORE);
      if (!pooled) return refuse(404, body.pooled === 'first' ? `No spare ${conn.label} bot is parked. Park one under ⚙ Settings → ${conn.label}, or paste a token.` : 'No such parked bot.');
      try { body = conn.credsFromSecret(await secrets.get(pooled.secretRef)); }
      catch { return refuse(409, 'That parked bot has lost its token — delete it from the pool and park it again.'); }
    }
    if (!pooled && caller.throttled()) return refuse(429, TOKEN_CHECK_THROTTLED);
    let verified;
    let secretValue: string;
    try {
      verified = await conn.verify(body);
      secretValue = conn.secretValue(body);
    } catch (err) {
      if (err instanceof ConnectorError) {
        // A busy platform (429/5xx) is not a refused token (night review).
        if (!pooled && !err.busy) caller.refused();
        return refuse(400, err.userMessage);
      }
      throw err;
    }
    const clash = store.findAgentUsingAccount(verified.accountId, kind);
    if (clash && clash.id !== agent.id) {
      // The name only when it is the caller's own agent: a token in hand does
      // not buy another owner's agent names. Telegram's refusals name it to its
      // members and the machine owner too, who may see it (wearerWords, src/domain/botWearer.ts).
      const where = clash.ownerId === caller.me ? ` to "${clash.name}"` : ' to another agent on this machine';
      return refuse(409, `That ${conn.label} app is already connected${where}. Each agent needs its own app.`);
    }
    // A pasted bot parked by someone else, the house's or another person's: a
    // token in hand does not make it the caller's. Connected, its pool row was
    // deleted below, and it came back from the agent parked as the caller's
    // own (parkDiscordBot, with no pooledShared): out of everyone else's list,
    // and the caller's to delete (HB-1747). The machine owner gives and takes
    // house bots; your own spare pasted is the same as taking it. The park's
    // words (spareBots.ts park, and Telegram's parkTelegram): a token holder
    // learns nothing new. Asked again under the lock, just before the row is
    // written: one parked while the token was stored (HB-1751).
    const parkedByAnother = (): boolean => {
      const parked = store.getDiscordBot(verified.accountId);
      return !!parked && (parked.kind ?? 'discord') === kind && parked.ownerId !== caller.me && !caller.ownsMachine();
    };
    if (!pooled && parkedByAnother()) return refuse(409, 'That bot is already parked.');
    // A pasted token of a bot kept for its archived agent's restore alone
    // (restoreOnly): refused as a pick of it is, to its owner and the machine
    // owner too, or it went on this agent beside the copy and its kept row
    // was deleted below (HB-1766 review 2 #1). Asked again under the lock.
    const keptForRestore = (): boolean => {
      const parked = store.getDiscordBot(verified.accountId);
      return !!parked && (parked.kind ?? 'discord') === kind && restoreOnly(store, parked);
    };
    if (!pooled && keptForRestore()) return refuse(409, KEPT_FOR_RESTORE);
    const secretRef = `channel/${agent.id}/${kind}`;
    // Written under the agent's busy flag, with "already has one" asked again
    // inside it: two attaches at once (a double-click; the app and the
    // manager) both passed the check above, and the loser deleted the
    // winner's token, which lives under the same key (night review).
    // The agent asked again too: deleted while the platform was asked, the
    // tombstone got a channel row and a stored token (HB-0568).
    let outcome: 'ok' | 'has-one' | 'taken' | 'gone' | 'not-ready' | 'spare-gone' | 'parked' | 'kept';
    try {
      outcome = await whileBusy(agent.id, 'channel-attach', async () => {
        if (agentGone(agent.id)) return 'gone' as const;
        const now = store.getAgent(agent.id);
        if (!now?.runtimeRef || (now.state !== 'RUNNING' && now.state !== 'STOPPED')) return 'not-ready' as const;
        if (store.getChannelForAgent(agent.id, kind)) return 'has-one' as const;
        // The spare judged as it is once the lock is held, as a swap's is: one
        // removed from the pool while the platform was asked was still connected
        // (HB-1154). One taken by another agent is the insert's ChannelTakenError.
        return writeChatSecret(store.rawDb(), secrets, secretRef, secretValue, commit => {
          const spare = pooled && parkedBotToTake(caller.me, pooled.applicationId, kind);
          if (pooled && (verified.accountId !== pooled.applicationId || !sameParkedApp(spare, pooled) || (ask.fields.pooled === 'first' && spare?.archivedFor))) return 'spare-gone' as const;
          if (!pooled && parkedByAnother()) return 'parked' as const;
          if (keptForRestore()) return 'kept' as const;
          try {
            commit(ref => {
              store.insertChannel({
                id: randomUUID(), agentId: agent.id, kind, accountId: verified.accountId, secretRef: ref,
                deepLink: verified.deepLink, createdAt: new Date().toISOString(),
                settings: {
                  ...verifiedRoomSettings(verified, spare && spare.servers),
                  displayName: verified.displayName,
                  ...(verified.addToServerUrl ? { addToServerUrl: verified.addToServerUrl } : {}),
                  warnings: verified.warnings,
                  rooms: { mode: 'off' },
                  // Remembered so a house bot goes back to the house when removed,
                  // and a spare goes back to the pool even on a delete that forgets
                  // the agent's bots (?recycleBot=0; HB-1419 review).
                  ...(pooled && pooled.ownerId === null ? { pooledShared: true } : {}),
                  ...(pooled ? { fromPool: true } : {}),
                },
              });
              const taken = store.getDiscordBot(verified.accountId);
              if (taken && (taken.kind ?? 'discord') === kind) {
                if (!pooled && taken.ownerId !== caller.me && !caller.ownsMachine()) {
                  trace(agent.id)('channel.spare_left', { kind, accountId: taken.applicationId });
                  return;
                }
                store.deleteDiscordBot(taken.applicationId);
                return [taken.secretRef];
              }
            });
          } catch (err) {
            if (err instanceof ChannelTakenError) return 'taken' as const;
            throw err;
          }
          return 'ok' as const;
        });
      });
    } catch (err) {
      if (err instanceof AgentBusyError) return refuse(409, err.userMessage);
      throw err;
    }
    if (outcome === 'gone') return refuse(409, AGENT_GONE);
    if (outcome === 'not-ready') return refuse(409, `It changed while ${conn.label} was checked (it is ${String(store.getAgent(agent.id)?.state ?? 'gone').toLowerCase()}): try again once it is running.`);
    if (outcome === 'has-one') return refuse(409, `It already has ${conn.label}. Remove it first to connect a different app.`);
    if (outcome === 'taken') return refuse(409, `That ${conn.label} app was just connected to another agent. Each agent needs its own app.`);
    if (outcome === 'spare-gone') return refuse(409, 'That spare bot left the pool meanwhile — pick another one.');
    if (outcome === 'parked') return refuse(409, 'That bot is already parked.');
    if (outcome === 'kept') return refuse(409, KEPT_FOR_RESTORE);
    // The owner's identity on this channel: known from an owner seat on one of their own agents,
    // it is bound here now and the rebuild admits it — no first message to
    // wait for. Not known, the owner's own first DM shows up as a knock they
    // approve with "That's me": a Discord bot is visible to a whole server,
    // so "the first person to write wins the owner's seat" is no rule for it
    // (2026-09-25). Telegram keeps its claim window: a new bot's username is
    // known to its owner alone.
    const ownerKnown = store.transact(() => {
      if (store.memberIdentities(agent.id, agent.ownerId)[kind]) return true;
      const elsewhere = store.identityOfUserAnywhere(agent.ownerId, kind);
      return !!elsewhere && store.bindMemberIdentity(agent.id, agent.ownerId, kind, elsewhere);
    }, 'immediate');
    trace(agent.id)('channel.attached', { kind, accountId: verified.accountId, fromPool: !!pooled, ownerKnown });
    // A pool bot is ours, serving one agent after another: named for the
    // agent it now serves, like a Telegram pool bot on lease. A bot the owner
    // pasted keeps its name until they press Sync name (or rename the agent).
    if (pooled && conn.rename) await renameChannelBot(agent, store.getChannelForAgent(agent.id, kind)!, agent.name);
    // A reused bot may still sit in someone's DMs with the previous agent's
    // conversation above: mark the seam for them (Telegram's rule).
    if (pooled?.priorChatIds?.length) {
      const told = await dmChannelPeople(agent, kind, secretRef, reassignedNote(agent.name), pooled.priorChatIds);
      trace(agent.id)('channel.reassigned_marked', { kind, told });
    }
    // A sleeper is the exception: nothing wakes it for Discord or Slack (nothing
    // queues their messages), so asleep it could never answer there. It comes
    // up now, as the connect dialog says. Stopped by its owner, it stays so.
    const nowAgent = store.getAgent(agent.id) ?? agent;
    const applied = nowAgent.hibernatedAt ? (kickRebuild(agent.id) ? 'rebuilding' : 'not-started') : rebuildOrOwe(nowAgent);
    return answer(202, { ...publicChannel(store.getChannelForAgent(agent.id, kind)!), ...pendingRebuildReply(applied) });
  };

  const setAppRooms = async (agent: Agent, kindAsked: string, ask: { mode: unknown; roomId: unknown }): Promise<ChangeAnswer> => {
    const conn = connectorFor(kindAsked);
    if (!conn) return refuse(404, 'Unknown channel.');
    const row = store.getChannelForAgent(agent.id, conn.kind);
    if (!row) return refuse(404, `It has no ${conn.label}.`);
    const busy = refuseAgentWork(agent, { busyMessage: BUSY });
    if (busy) return busy;
    const mode = ask.mode;
    // "Every server/channel it is in" exists for Discord AND Slack (the seed
    // writes both; the sheet offered it for Slack and this refused it — 2026-09-27).
    if (mode !== 'off' && mode !== 'room' && !(mode === 'members' && (conn.kind === 'discord' || conn.kind === 'slack'))) {
      return refuse(400, conn.kind === 'discord' ? 'Choose off, every server it is in, or one server by its ID.'
        : conn.kind === 'slack' ? 'Choose off, every channel it is in, or one channel by its ID.' : 'Choose off, or one room by its ID.');
    }
    const roomId = typeof ask.roomId === 'string' ? ask.roomId.trim() : '';
    if (mode === 'room' && !ROOM_ID[conn.kind].test(roomId)) {
      return refuse(400, conn.kind === 'slack'
        ? 'Give the channel ID (it starts with C and is at the end of the channel\'s link), not its name.'
        : 'Give the server ID (a long number: right-click the server with Developer Mode on → Copy Server ID).');
    }
    // A room with nobody admitted would be open to everyone in it (OpenClaw
    // reads no `users` as "anyone"), so the room waits for the first link.
    if (mode !== 'off' && !peopleOn(agent, conn.kind).length) {
      return refuse(409, `Link yourself first: send the bot a direct message and approve it under ${conn.label} ("That's me"). Then choose where it answers.`);
    }
    store.setChannelSettings(agent.id, conn.kind, { ...(row.settings ?? {}), rooms: mode === 'room' ? { mode, roomId } : { mode } });
    trace(agent.id)('channel.rooms', { kind: conn.kind, mode });
    const fresh = store.getAgent(agent.id) ?? agent;
    const applied = fresh.state === 'RUNNING' || fresh.state === 'STOPPED' ? rebuildOrOwe(fresh) : undefined;
    return answer(200, { ...publicChannel(store.getChannelForAgent(agent.id, conn.kind)!), ...pendingRebuildReply(applied) });
  };

  const removeApp = async (agent: Agent, kindAsked: string): Promise<ChangeAnswer> => {
    const conn = connectorFor(kindAsked);
    if (!conn) return refuse(404, 'Unknown channel.');
    const row = store.getChannelForAgent(agent.id, conn.kind);
    if (!row) return refuse(404, `It has no ${conn.label}.`);
    const busy = refuseAgentWork(agent, { busyMessage: BUSY });
    if (busy) return busy;
    // The bot is parked for the next agent (its tokens, rooms and name kept)
    // rather than thrown away — Discord's and Slack's alike.
    let parked = false;
    let told = 0;
    // Stop, say goodbye, park and delete under the busy flag, and only the
    // bot this request was about: a swap from another tab during the
    // farewells used to have its NEW bot's row deleted here, losing both bots
    // (night review). The goodbye is inside too, once the agent is stopped:
    // sent first, people were told it had gone from a bot that a concurrent
    // change then kept, or that could not be stopped (HB-0064).
    let outcome: 'done' | 'changed' | 'busy' | 'not-stopped';
    try {
      outcome = await whileBusy(agent.id, 'channel-detach', async () => {
        const now = store.getChannelForAgent(agent.id, conn.kind);
        if (!now || now.accountId !== row.accountId) return 'changed' as const;
        const stopped = await stopForBotHandover(agent);
        if (!stopped) return 'not-stopped' as const;
        // While the token is still the agent's (Telegram's detach farewell):
        // people who reached it here lose it.
        told = await dmChannelPeople(agent, conn.kind, now.secretRef, `👋 ${agent.name} no longer answers on ${conn.label}. Its owner took it off ${conn.label}; it is not gone. Reach it another way, or ask its owner.`);
        try { await parkDiscordBot({ store, secrets }, agent.ownerId, now); parked = true; }
        catch (err) { trace(agent.id)('channel.park_failed', { kind: conn.kind, error: String(err).slice(0, 200) }); }
        retireChatSecrets(store.rawDb(), secrets, () => {
          store.deleteChannelForAgent(agent.id, conn.kind);
          return parked ? [] : [now.secretRef];
        });
        return 'done' as const;
      });
    } catch (err) {
      if (!(err instanceof AgentBusyError)) throw err;
      outcome = 'busy';
    }
    if (outcome === 'busy') return refuse(409, BUSY);
    if (outcome === 'not-stopped') return refuse(409, 'Its runtime could not be confirmed stopped. The bot is still connected; try again when its machine answers.');
    if (outcome === 'changed') return refuse(409, `Its ${conn.label} bot changed meanwhile — look again before removing it.`);
    trace(agent.id)('channel.detached', { kind: conn.kind, accountId: row.accountId, parked, told });
    let applied: ReturnType<typeof rebuildOrOwe> | undefined;
    if (agent.runtimeRef && (agent.state === 'RUNNING' || agent.state === 'STOPPED')) {
      // OpenClaw's own approval store outlives the config: scrubbed, or the
      // next bot under this account key admits the people this one had.
      await scrubChannelAllowlist(
        { store, provider: providerFor(agent.hostId), log: trace(agent.id) },
        { agentId: agent.id, runtimeRef: agent.runtimeRef, kind: conn.kind, accountId: CHANNEL_ACCOUNT },
      ).catch(() => false);
      applied = rebuildOrOwe(agent, { handover: true });
    }
    return answer(202, { removed: conn.kind, parked, ...pendingRebuildReply(applied) });
  };

  /**
   * Ask the platform again about a connected channel, from the stored token:
   * Discord's server list and its "not in any server yet" / "intent is off"
   * warnings were frozen at connect time, so the card kept nagging after the
   * owner had fixed exactly that. No token is pasted, none is returned.
   */
  const recheck = async (agent: Agent, kindAsked: string): Promise<ChangeAnswer> => {
    // One re-check per agent at a time: each is an outbound call to the platform with the stored token,
    // and nothing else bounded how often (CodeQL js/missing-rate-limiting #74, 2026-10-24).
    const rechecking = startRecheck(agent.id);
    if (!rechecking) return refuse(409, 'This agent is being re-checked already — wait for it.');
    try {
    if (kindAsked === 'telegram') {
      // Telegram's check is getMe: the bot answers, what it is called, and
      // whether BotFather lets it into groups and lets it read them — the
      // two settings that make "it ignores the group" (the old group-readiness
      // check, now the same Re-check the other apps have).
      const row = store.getChannelForAgent(agent.id, 'telegram');
      if (!row) return refuse(404, 'It has no Telegram bot.');
      let token: string;
      try { token = await secrets.get(row.secretRef); } catch { return refuse(409, 'Its Telegram token is missing — remove the bot and add one again.'); }
      let me: { ok?: boolean; result?: { username?: string; first_name?: string; can_join_groups?: boolean; can_read_all_group_messages?: boolean } };
      let status: number;
      try {
        const res = await (deps.telegramFetch ?? fetch)(`https://api.telegram.org/bot${token}/getMe`, { signal: AbortSignal.timeout(6000) });
        status = res.status;
        me = (await res.json().catch(() => ({}))) as typeof me;
      } catch { return refuse(502, "Couldn't reach Telegram — try again."); }
      if (!me?.ok || !me.result) {
        // A body of JSON null is no answer either, not a 500 (HB-1260 review).
        // Only Telegram's own "no" (401 or 404) judges the token, as when a
        // token is pasted (verifyBotToken). A rate limit, a 5xx or an outage
        // page told the owner to fetch a fresh token for a healthy bot (HB-1038).
        if (telegramRefusedToken(status, me)) return refuse(400, 'Telegram refused the bot token. Add the bot again with a fresh token from @BotFather.');
        return refuse(502, telegramUnanswered(status));
      }
      const warnings: string[] = [];
      const ga = agent.groupAccess?.mode ?? 'members';
      if (ga !== 'off' && !me.result.can_join_groups) warnings.push('Groups are off at BotFather: /setjoingroups → Enable, or it cannot be added to a group.');
      if (ga !== 'off' && !me.result.can_read_all_group_messages) warnings.push('Privacy mode is on: in a group it only sees @mentions and commands. /setprivacy → Disable at BotFather, then remove and re-add it to the group.');
      // Judged against the row as it is NOW, as the other apps' are: a bot
      // swapped in while Telegram was asked got the old bot's name (HB-0598).
      const nowRow = store.getChannelForAgent(agent.id, 'telegram');
      if (!nowRow || nowRow.accountId !== row.accountId || nowRow.secretRef !== row.secretRef) return refuse(409, 'Its Telegram bot changed meanwhile — look again.');
      const st = (nowRow.settings ?? {}) as Record<string, unknown>;
      store.setChannelSettings(agent.id, 'telegram', { ...st, botName: me.result.first_name, warnings, checkedAt: new Date().toISOString() });
      rememberBotName(agent.id, me.result.first_name, nowRow.secretRef);
      trace(agent.id)('channel.rechecked', { kind: 'telegram', warnings: warnings.length });
      return answer(200, await publicTelegramChannel(agent, store.getChannelForAgent(agent.id, 'telegram')!));
    }
    const conn = connectorFor(kindAsked);
    if (!conn) return refuse(404, 'Unknown channel.');
    const row = store.getChannelForAgent(agent.id, conn.kind);
    if (!row) return refuse(404, `It has no ${conn.label}.`);
    let secret: string;
    try { secret = await secrets.get(row.secretRef); } catch { return refuse(409, `Its ${conn.label} token is missing — remove ${conn.label} and connect it again.`); }
    let verified;
    try { verified = await conn.verify(conn.credsFromSecret(secret)); }
    catch (err) {
      if (err instanceof ConnectorError) return refuse(400, err.userMessage);
      throw err;
    }
    // "Every server/channel it is in" is written into its config at a rebuild:
    // say when the places changed, so the app can offer the rebuild that makes
    // it answer there (use-case walk-through, 2026-09-27).
    const ids = (v: unknown) => (Array.isArray(v) ? (v as Array<{ id?: unknown }>).map((g) => String(g?.id ?? '')).filter(Boolean).sort().join(',') : '');
    // Judged against the row as it is NOW: a rooms change made while the
    // platform was being asked must not be written back over (night review).
    const nowRow = store.getChannelForAgent(agent.id, conn.kind);
    if (!nowRow || nowRow.accountId !== row.accountId) return refuse(409, `Its ${conn.label} changed meanwhile — look again.`);
    const cur = (nowRow.settings ?? {}) as Record<string, unknown>;
    const settings = verifiedRoomSettings(verified, cur.servers);
    const listed = settings.servers;
    const placesChanged = listed !== undefined && (cur.rooms as { mode?: string } | undefined)?.mode === 'members'
      && ids(cur.servers) !== ids(listed);
    store.setChannelSettings(agent.id, conn.kind, {
      ...cur, ...settings, displayName: verified.displayName,
      ...(verified.addToServerUrl ? { addToServerUrl: verified.addToServerUrl } : {}),
      warnings: verified.warnings, checkedAt: new Date().toISOString(),
      rooms: cur.rooms ?? { mode: 'off' },
    });
    trace(agent.id)('channel.rechecked', { kind: conn.kind, warnings: verified.warnings.length });
    return answer(200, { ...publicChannel(store.getChannelForAgent(agent.id, conn.kind)!), placesChanged });
    } finally { rechecking(); }
  };

  /**
   * Change the bot an agent answers on, keeping the agent.
   *
   * Everything that matters survives, because none of it belongs to the bot:
   * memory and files are on the volume, and members are keyed to each
   * *person's* Telegram id, so nobody re-pairs. What cannot survive is the
   * conversation itself — Telegram scrollback belongs to the bot — so the
   * agent says where it is going on the old bot first, while it still can. A
   * bot cannot message someone who has never started a chat with it, so that
   * farewell is the only chance to tell them.
   *
   * The new identity comes from the pool: leasing is the path that renames the
   * bot, announces the handover and keeps the ledger straight. Paste a fresh
   * BotFather token into the pool first if you want a specific one.
   */
  const swapTelegram = async (agent: Agent): Promise<ChangeAnswer> => {
    if (!agent.runtimeRef) return refuse(404, 'Not found');
    const busy = refuseAgentWork(agent, { isArchiving });
    if (busy) return busy;
    if (agent.state !== 'RUNNING' && agent.state !== 'STOPPED') {
      return refuse(409, `It is ${agent.state.toLowerCase()} — wait for it to settle first.`);
    }
    const old = store.getChannelForAgent(agent.id, 'telegram');
    if (!old) return refuse(409, 'This agent has no Telegram bot to change.');
    if (!deps.channel.pool.availableCount(agent.ownerId, store.ownerPrefs(agent.ownerId).ownBotsOnly)) {
      return refuse(409, 'No spare bot to move to. Add one under ⚙ Settings → Messaging → Telegram → Add a bot, then try again.');
    }

    // The whole handover holds the agent's lifecycle lock, judged again once
    // it is held: lease, farewell, stop, old bot back, row swapped. Holding it
    // only for the stop let a Start or a Rebuild land between the old bot
    // going back and the new row; a pasted bot was parked (free to lease) BEFORE
    // the stop, and a stop that failed still swapped the row — the agent kept
    // polling a bot the next agent could take (concurrency review, 2026-10-09).
    type Swapped = { fresh: { accountId: string; secretRef: string; deepLink?: string }; told: number; left: OthersElsewhere };
    let out: Swapped | { code: number; error: string };
    try {
      out = await whileBusy(agent.id, 'telegram-swap', async (): Promise<Swapped | { code: number; error: string }> => {
        const now = store.getAgent(agent.id);
        if (!now?.runtimeRef || (now.state !== 'RUNNING' && now.state !== 'STOPPED') || now.migratedTo || now.hostId !== agent.hostId
          || store.getChannelForAgent(agent.id, 'telegram')?.accountId !== old.accountId) {
          return { code: 409, error: 'It changed meanwhile — look again, then try again.' };
        }
        const left = botElsewhere(store, now);
        // Lease the new identity BEFORE letting go of the old one: the farewell
        // has to name it, and a failure here must leave the agent as it was.
        let fresh;
        try {
          // Never its own bot back: pool leasing is idempotent per agent, so
          // without the exclusion a pool-bot agent was "moved" to the bot it had,
          // which the release below then freed under it (night review, 2026-09-27).
          // "Own bots only" as the spare count above judged it (HB-0994).
          fresh = await deps.channel.provision({
            agentId: agent.id, agentName: agent.name, slug: agent.slug, ownerId: agent.ownerId, exclude: [old.accountId],
            stageSecret: (base, value) => stageChatSecret(store.rawDb(), secrets, base, value),
            ownBotsOnly: store.ownerPrefs(agent.ownerId).ownBotsOnly,
          });
        } catch (err) {
          // Every spare counted above turned out dead at Telegram, or went to another agent meanwhile.
          if (err instanceof ChannelSetupRequired) return { code: 409, error: 'No spare bot to move to that works. Add one under ⚙ Settings → Messaging → Telegram → Add a bot, then try again.' };
          return { code: 409, error: `Could not take a spare bot: ${String((err as Error)?.message ?? err).slice(0, 160)}` };
        }
        try {
          if (fresh.accountId.toLowerCase() === old.accountId.toLowerCase()) {
            return { code: 409, error: 'No other spare bot to move to. Add one under ⚙ Settings → Messaging → Telegram → Add a bot, then try again.' };
          }
          const clash = store.findAgentUsingAccount(fresh.accountId);
          if (clash && clash.id !== agent.id) {
            // Back unused, as the attach gives one back: released with no
            // reason, the lease's agent (this one) was the departing one, and
            // its people were told "end of this agent" on the other agent's
            // live bot, whose idle name was queued too.
            // A pasted token held for this agent, for that agent's bot: only
            // what is held for this one goes, as the attach's clash leaves it.
            // Released, its token went, under the bot's name, which may be the
            // other agent's stored token.
            const pool = (deps.channel as { pool?: { owns(u: string): boolean; returnUnused?(u: string, agentId: string, secretRef?: string): void } }).pool;
            if (pool?.returnUnused && pool.owns(fresh.accountId)) pool.returnUnused(fresh.accountId, agent.id, fresh.secretRef);
            else await fresh.manualWrite?.consume();
            // No caller here: the route is the agent's owner's (wearerWords).
            return { code: 409, error: `@${fresh.accountId} already belongs to ${wearerWords(clash, wearerViewer(store, agent.ownerId, false))}.` };
          }

          // Say goodbye on the bot that still works, and where to find it next.
          // Not on one that a copy may be answering on: that chat goes on (HB-2200).
          const told = left ? 0 : await announceToMembers(
            { store, provider: providerFor(now.hostId), log: trace(agent.id) },
            {
              agentId: agent.id, runtimeRef: now.runtimeRef, accountId: old.accountId,
              text: `📮 ${agent.name} is moving to @${fresh.accountId}. Open that bot and say hi — this chat will stop answering. Everything it knows comes with it.`,
            },
          ).catch(() => 0);

          // Stopped before its old bot goes anywhere: until its rebuild the
          // container still polls that token (regression review, 2026-09-28).
          // Not stopped: nothing changes — the old bot stays its own, the new
          // lease goes back, and the owner is told to try again.
          if (!(await stopForBotHandover(now))) {
            if (fresh.poolLease) deps.channel.pool.returnUnused(fresh.accountId, agent.id, fresh.secretRef);
            return { code: 409, error: `It would not stop, so it stays on @${old.accountId}. Try again in a moment.` };
          }
          const pool = deps.channel.pool;
          const leftToCopy = !!left || pool?.leaseHandedOff?.(old.accountId, agent.id);
          const replace = () => {
            if (!telegramPoolAllowsSetup(store.rawDb(), fresh.accountId, agent.id, fresh.secretRef, fresh.poolLease)) {
              throw new ChannelTakenError('telegram', fresh.accountId);
            }
            store.replaceChannelRow(agent.id, 'telegram', {
              id: randomUUID(), agentId: agent.id, kind: 'telegram',
              accountId: fresh.accountId, secretRef: fresh.secretRef, deepLink: fresh.deepLink,
              createdAt: new Date().toISOString(),
            } as never);
            if (leftToCopy) pool.markLeftToCopy(old.accountId, agent.id);
            if (left) noteBotLeft(store, now);
          };
          try {
            let replaced = false;
            if (pool && !left && !pool.owns(old.accountId)) {
              try {
                await pool.addToPool(old.accountId, await secrets.get(old.secretRef), agent.ownerId, {
                  handoff: { agentId: agent.id, secretRef: old.secretRef },
                  afterPark: () => { replace(); replaced = true; },
                });
              } catch (err) {
                if (err instanceof ChannelTakenError) throw err;
                replaced = false;
                trace(agent.id)('channel.recycle_failed', { error: String(err).slice(0, 200) });
              }
            }
            if (!replaced) retireChatSecrets(store.rawDb(), secrets, () => { replace(); return [old.secretRef]; });
          } catch (err) {
            if (!(err instanceof ChannelTakenError)) throw err;
            if (fresh.poolLease) pool.returnUnused?.(fresh.accountId, agent.id, fresh.secretRef);
            rebuildOrOwe(agent, { handover: true });
            return { code: 409, error: 'That bot changed while the agent stopped. Its previous bot is still connected.' };
          }
          if (left) trace(agent.id)('bot.not_parked', { why: left });
          if (left && !pool.owns(old.accountId)) { /* a pasted one: its token went with its row */ }
          else if (leftToCopy) await pool.removeFromPool(old.accountId, { leasedTo: agent.id }).catch(() =>
            trace(agent.id)('pool.left_lease_kept', { username: old.accountId, agentId: agent.id }));
          else await deps.channel.release(old.accountId, { reason: 'swapped', agentId: agent.id, rowSecretRef: old.secretRef }).catch((err: unknown) =>
            deps.warn({ agentId: agent.id, err: String(err) }, 'old bot release failed'));
          forgetBotName(agent.id);
          trace(agent.id)('channel.swapped', { from: old.accountId, to: fresh.accountId, told });
          return { fresh, told, left };
        } finally { await fresh.manualWrite?.finish(); }
      });
    } catch (err) {
      if (err instanceof AgentBusyError) return refuse(409, err.userMessage);
      throw err;
    }
    if ('error' in out) return refuse(out.code, out.error);
    const { fresh, told, left } = out;

    // A rebuild writes the whole Telegram block from the new row — the account
    // key, the token, the allowlist and the door policy together. Doing that by
    // hand on a live config is the class of edit that has bitten us twice.
    const applied = rebuildOrOwe(agent, { handover: true });
    return answer(200, {
      swapped: true, from: old.accountId, to: fresh.accountId,
      deepLink: fresh.deepLink, told, rebuilding: applied === 'rebuilding',
      ...(left ? { botLeft: leftWords(old.accountId, left) } : {}),
      ...pendingRebuildReply(applied),
    });
  };

  /**
   * Move an agent onto a spare Discord bot in one step — Telegram's "Swap
   * bot", for the pool of parked Discord bots. The people linked there stay
   * linked (same Discord ids); the old bot is parked with its name and
   * servers; the new one is named for the agent; the chat is told where to
   * find it next.
   */
  const swapApp = async (agent: Agent, kindAsked: string, ask: { pooled: string }, caller: ChangeCaller): Promise<ChangeAnswer> => {
    if (!agent.runtimeRef) return refuse(404, 'Not found');
    const busy = refuseAgentWork(agent, { isArchiving });
    if (busy) return busy;
    if (agent.state !== 'RUNNING' && agent.state !== 'STOPPED') return refuse(409, `It is ${agent.state.toLowerCase()} — wait for it to settle first.`);
    const conn = connectorFor(kindAsked);
    if (!conn) return refuse(404, 'Unknown channel.');
    const kind = conn.kind;
    const old = store.getChannelForAgent(agent.id, kind);
    if (!old) return refuse(409, `This agent has no ${conn.label} bot to change.`);
    const wanted = parkedBotToTake(caller.me, ask.pooled, kind);
    if (!wanted && keptForItsRestore(caller.me, ask.pooled)) return refuse(409, KEPT_FOR_RESTORE);
    if (!wanted) {
      return refuse(409, `No spare bot to move to. Park one under ⚙ Settings → Messaging, then try again.`);
    }
    let token: string;
    try { token = await secrets.get(wanted.secretRef); } catch { return refuse(409, 'That parked bot has lost its token — delete it from the pool and park it again.'); }
    let verified;
    try { verified = await conn.verify(conn.credsFromSecret(token)); }
    catch (err) { if (err instanceof ConnectorError) return refuse(400, `The spare bot: ${err.userMessage}`); throw err; }
    const clash = store.findAgentUsingAccount(verified.accountId, kind);
    if (clash) return refuse(409, 'That bot is already connected to an agent.');
    // The stop first (HB-0997), then the new row (one transaction; a spare
    // taken meanwhile is a 409 and nothing has moved) and, with nothing
    // awaited between, the old bot parked, then the goodbye. An older order
    // parked the bot before the insert, so a lost race left the agent with no
    // row and its bot already gone (30th audit); the next one parked it after
    // the goodbye, so it was neither worn nor parked while the platform was
    // asked (HB-1752). Busy for the whole of it: a second swap or a rebuild waits.
    const newName = String((verified.settings as Record<string, unknown>).botName ?? 'its new bot');
    // The new bot's token under a key of its own: the old bot's token sits under
    // `channel/<agent>/<kind>` (or an earlier swap's key), and writing the new one
    // there overwrote it — the old bot was parked holding the NEW token and its
    // secret then deleted, cutting the agent off both (use-case audit, 2026-09-27).
    let told = 0;
    /** Whom the spare wrote to for the agent it served before (read once the lock is held). */
    let priorChats: string[] = [];
    let parked = false;
    let stopped = false;
    let swapped: 'ok' | 'taken' | 'changed' | 'spare-gone' | 'not-stopped';
    try {
      swapped = await whileBusy(agent.id, 'channel-swap', async () => {
        // Judged again once the lock is held: a swap that finished while this
        // one's spare was being checked had moved the agent to another bot,
        // and this one, carrying on from the bot it saw first, replaced that
        // newer bot and never parked it (HB-0988).
        const now = store.getAgent(agent.id);
        const nowRow = store.getChannelForAgent(agent.id, kind);
        if (!now?.runtimeRef || (now.state !== 'RUNNING' && now.state !== 'STOPPED')
          || !nowRow || nowRow.id !== old.id || nowRow.accountId !== old.accountId || nowRow.secretRef !== old.secretRef) return 'changed' as const;
        const spare = store.getDiscordBot(wanted.applicationId);
        if (!spare || spare.secretRef !== wanted.secretRef) return 'spare-gone' as const;
        priorChats = spare.priorChatIds ?? [];
        if (store.findAgentUsingAccount(verified.accountId, kind)) return 'taken' as const;
        // Stopped, and confirmed, BEFORE anything is committed, as the
        // Telegram swap does. A stop that could not be confirmed still
        // replaced the row, deleted the old bot's token and used up the
        // spare, and answered swapped: true while the old container could
        // still be answering on the old bot (HB-0997). Not stopped: nothing
        // has moved, the old bot stays and the spare stays parked.
        if (!(await stopForBotHandover(agent))) return 'not-stopped' as const;
        stopped = true;
        // Replace the channel and park the departing bot without yielding between the rows
        // (HB-1752). A failed park still lets the swap finish. A refused channel replacement
        // leaves the old bot on its agent and discards the prepared credentials.
        const replace = () => {
          try {
            writeChatSecret(store.rawDb(), secrets, `channel/${agent.id}/${kind}/${verified.accountId}`, token, commit => {
              const current = parkedBotToTake(caller.me, wanted.applicationId, kind);
              if (verified.accountId !== wanted.applicationId || !sameParkedApp(current, wanted) || (ask.pooled === 'first' && current?.archivedFor)) throw new ChannelTakenError(kind, wanted.applicationId);
              commit(secretRef => {
                store.replaceChannelRow(agent.id, kind, {
                  id: randomUUID(), agentId: agent.id, kind, accountId: verified.accountId, secretRef,
                  deepLink: verified.deepLink, createdAt: new Date().toISOString(),
                  settings: {
                    ...verifiedRoomSettings(verified, spare.servers), displayName: verified.displayName,
                    ...(verified.addToServerUrl ? { addToServerUrl: verified.addToServerUrl } : {}),
                    warnings: verified.warnings, rooms: (old.settings?.rooms as unknown) ?? { mode: 'off' },
                    ...(wanted.ownerId === null ? { pooledShared: true } : {}),
                    fromPool: true,
                  },
                });
                store.deleteDiscordBot(wanted.applicationId);
                return [wanted.secretRef];
              });
            });
            return { ok: true as const };
          } catch (error) {
            return { ok: false as const, error };
          }
        };
        let replacement: ReturnType<typeof replace> | undefined;
        let farewellRef = old.secretRef;
        let departing: ReturnType<typeof holdChatSecret> | undefined;
        let parkError: unknown;
        try {
          const { parked: row, token: departingToken } = await stageDiscordPark({ store, secrets }, agent.ownerId, old);
          await withSpareSecret(store.rawDb(), secrets, row.secretRef, departingToken, commit => {
            commit(ref => {
              replacement = replace();
              if (!replacement.ok) throw replacement.error;
              const prior = store.getDiscordBot(row.applicationId)?.secretRef;
              store.upsertDiscordBot({ ...row, secretRef: ref });
              farewellRef = ref;
              return [prior, old.secretRef];
            });
            departing = holdChatSecret(store.rawDb(), secrets, farewellRef);
          });
          parked = true;
        } catch (err) { parkError = err; }
        if (!parked && (!replacement || replacement.ok)) {
          // The spare insert rolled back, or staging failed. Commit the swap
          // alone, retaining its old token until the farewell finishes.
          store.transact(() => {
            replacement = replace();
            if (replacement.ok) {
              farewellRef = old.secretRef;
              departing = holdChatSecret(store.rawDb(), secrets, farewellRef);
            }
          }, 'immediate');
        }
        if (!replacement?.ok) {
          if (replacement?.error instanceof ChannelTakenError) return 'taken' as const;
          throw replacement?.error;
        }
        if (!parked) trace(agent.id)('channel.park_failed', { kind, error: String(parkError).slice(0, 200) });
        try {
          told = await dmChannelPeople(agent, kind, farewellRef, `📮 ${agent.name} is moving to the bot “${newName}”. Message that one from now on — this chat will stop answering. Everything it knows comes with it.`);
        } finally { await departing?.finish(); }
        return 'ok' as const;
      });
    } catch (err) {
      // Another change holds it (a rebuild the other swap started): refused, not a 500.
      if (err instanceof AgentBusyError) return refuse(409, err.userMessage);
      // Anything that failed once it had stopped (the store refusing the
      // row, say): it is not left down. It comes back up as the swap would
      // have brought it, on the bot its row names now.
      if (stopped) rebuildOrOwe(agent, { handover: true });
      throw err;
    }
    if (swapped === 'changed') return refuse(409, `Its ${conn.label} bot changed meanwhile — look again, then try again.`);
    if (swapped === 'spare-gone') return refuse(409, 'That spare bot left the pool meanwhile — pick another one.');
    if (swapped === 'not-stopped') return refuse(409, `It would not stop, so it stays on its ${conn.label} bot and the spare stays parked. Try again when its machine answers.`);
    if (swapped === 'taken') {
      // Taken by another agent while this one stopped: it stays on its old
      // bot, and comes back up the way the swap would have brought it.
      if (stopped) rebuildOrOwe(agent, { handover: true });
      return refuse(409, 'That spare bot was just taken by another agent — pick another one.');
    }
    trace(agent.id)('channel.swapped', { kind, from: old.accountId, to: verified.accountId, told, parked });
    const fresh = store.getChannelForAgent(agent.id, kind)!;
    if (conn.rename) await renameChannelBot(agent, fresh, agent.name);
    // The spare may still sit in someone's DMs with the agent it served
    // before: the seam is marked for them, as when an agent takes a spare.
    // The swap told only the old bot's people, and the spare's list went
    // with its pool row (HB-1049).
    if (priorChats.length) {
      const marked = await dmChannelPeople(agent, kind, fresh.secretRef, reassignedNote(agent.name), priorChats);
      trace(agent.id)('channel.reassigned_marked', { kind, told: marked });
    }
    const applied = rebuildOrOwe(agent, { handover: true });
    return answer(200, { swapped: true, from: old.accountId, to: verified.accountId, told, parked, rebuilding: applied === 'rebuilding', ...pendingRebuildReply(applied), channel: publicChannel(store.getChannelForAgent(agent.id, kind)!) });
  };

  /** A bot this caller could otherwise take by name, kept for its archived agent's restore alone (restoreOnly): refused in its own words. */
  const keptForItsRestore = (me: string, pooled: string): boolean => {
    const b = pooled === 'first' ? undefined : store.getDiscordBot(pooled);
    return !!b && (b.ownerId === null || b.ownerId === me) && restoreOnly(store, b);
  };

  /**
   * An archive's Discord bot and Slack app, parked for the archived agent
   * (`archivedFor`): its Unarchive wears them again. While a downloaded copy
   * or its container on its other Docker may answer on them (`elsewhere`,
   * recorded with the archive's stop, archive.ts; judged here for an archive
   * an older release began), they are kept the same way, token and all, but
   * nobody is told the agent no longer answers there, as it may; and no pick
   * by name takes them (restoreOnly, discordPool.ts): only its restore, or
   * its delete, which forgets them (HB-1766 review 1 #2).
   * Who is linked on them stays on record too: forgotten here, they were
   * still let in after the Unarchive by what OpenClaw had approved, while the
   * app said nobody was linked and a removal shut nobody out (HB-2138).
   */
  const parkArchivedChannels = async (agent: Agent, elsewhere?: OthersElsewhere): Promise<void> => {
    const why = elsewhere ?? (copyElsewhere(agent) ? 'a copy was downloaded' : botMayAnswerElsewhere(store, agent.id) ? 'held' : false);
    for (const kind of ['discord', 'slack'] as const) {
      const dc = store.getChannelForAgent(agent.id, kind);
      if (!dc) continue;
      if (why) trace(agent.id)('bot.kept_for_restore', { kind, why });
      const told = why ? 0 : await dmChannelPeople(agent, kind, dc.secretRef, `📥 ${agent.name} has been archived by its owner. This bot does not answer for it while it is archived.`);
      let parked = false;
      try { await parkDiscordBot({ store, secrets }, agent.ownerId, dc, { archivedFor: agent.id }); parked = true; }
      catch (err) {
        trace(agent.id)('channel.park_failed', { kind, error: String(err).slice(0, 200) });
        if (why) store.reserveExistingSpare(dc.accountId, kind, agent.id);
      }
      retireChatSecrets(store.rawDb(), secrets, () => {
        store.deleteChannelForAgent(agent.id, kind, true);
        return parked ? [] : [dc.secretRef];
      });
      trace(agent.id)('channel.detached', { kind, accountId: dc.accountId, parked, told, archived: true });
    }
  };

  return { addTelegram, removeTelegram, swapTelegram, swapApp, connectApp, setAppRooms, removeApp, recheck, publicChannel, publicTelegramChannel, peopleOn, parkArchivedChannels };
}

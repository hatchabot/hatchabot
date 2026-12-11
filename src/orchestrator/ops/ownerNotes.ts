import { ownerChatRoutes, tellOwner, type OwnerChatDeps } from '../../channels/notify.js';
import type { Agent } from '../../domain/types.js';
import { createOpsPush, type OpsPush, type OpsPushDeps } from '../../ops/push.js';
import type { SecretStore } from '../../secrets/secretStore.js';
import type { Store } from '../../store/store.js';
import { TASK_NOTES_PER_HOUR } from '../schedules/taskNotes.js';

/**
 * How Hatchabot reaches an owner personally (HB-1619; this was code of
 * `registerRoutes` in src/api/routes.ts): their own chat, on any app, for a
 * budget's, a spike's or a loop's message, and the "something is waiting"
 * note on their phone through their management agent's own bot, with a
 * budget of its own for task notes. No state of its own: the pushes' hourly
 * counts are `createOpsPush`'s (src/ops/push.ts).
 */
export interface OwnerNotes {
  /** The owner's own chat, on any app: from their Hatchabot agent's bot, else from the busy agent's own (channels/notify.ts). */
  ownerChat: OwnerChatDeps;
  chatReaches(ownerId: string, agentId?: string): boolean;
  notifyMachineOwner(headline: string, detail: string): void;
  /** A budget's, a spike's or a loop's message to its owner. */
  tellUsageSpike(ownerId: string, agent: Agent, text: string): ReturnType<typeof tellOwner>;
  /**
   * "Something is waiting" on the owner's phone, through their management
   * agent's own Telegram bot — the one thing the retired management bot did
   * that the app could not. One way only: confirming stays in the app.
   */
  opsPush: OpsPush;
  /** A task's run, told on the owner's phone (HB-0537): the same bot, a budget of its own, so a busy morning of reports never uses up the alerts' hour. */
  taskNotePush: OpsPush;
  /** Whether such a note has a way to the owner: their Hatchabot agent's Telegram bot with them linked on it, or its Discord. */
  ownerNoteReach(ownerId: string): boolean;
}

export interface OwnerNotesDeps {
  store: Store;
  secrets: SecretStore;
  /** How a message goes out (ApiDeps.pushFetch; the real fetch when unset). */
  pushFetch?: typeof fetch;
  /** A chat app's connector, for its direct message (the channels service's). */
  connectorFor: (kind: 'discord' | 'slack') => { dm?: (secret: string, userId: string, text: string) => Promise<boolean> } | undefined;
  /** The app's address, for a note's link (the reach service's; read at each note). */
  appUrl: () => string | undefined;
  log: (event: string, detail: Record<string, unknown>) => void;
}

export function createOwnerNotes(deps: OwnerNotesDeps): OwnerNotes {
  const { store, secrets, connectorFor } = deps;
  const ownerChat = {
    store, secrets,
    ...(deps.pushFetch ? { fetchImpl: deps.pushFetch } : {}),
    dmFor: (kind: 'discord' | 'slack') => {
      const conn = connectorFor(kind);
      return conn?.dm ? (secret: string, userId: string, text: string) => conn.dm!(secret, userId, text) : undefined;
    },
  };
  const tellUsageSpike = (ownerId: string, agent: Agent, text: string) => tellOwner(ownerChat, ownerId, agent.id, text);
  const opsPushDeps: OpsPushDeps = {
    botToken: async (ownerId) => {
      const ops = store.listAllActiveAgents().find((a) => a.ownerId === ownerId && a.ops);
      const row = ops && store.getChannelForAgent(ops.id, 'telegram');
      return row ? await secrets.get(row.secretRef).catch(() => undefined) : undefined;
    },
    chatId: (ownerId) => {
      const ops = store.listAllActiveAgents().find((a) => a.ownerId === ownerId && a.ops);
      // The owner's OWN Telegram on that agent: never a member's.
      return ops
        ? store.listMemberships(ops.id).find((m) => m.role === 'owner' && m.status === 'active')?.channelUserId
        : undefined;
    },
    appUrl: () => deps.appUrl(),
    // Discord: the manager's bot DMs the owner's linked Discord identity, from here.
    sendDiscord: async (ownerId, text, beforeSend) => {
      const ops = store.listAllActiveAgents().find((a) => a.ownerId === ownerId && a.ops);
      const row = ops && store.getChannelForAgent(ops.id, 'discord');
      const me = ops && store.memberIdentities(ops.id, ownerId).discord;
      const conn = connectorFor('discord');
      if (!row || !me || !conn?.dm) return false;
      const secret = await secrets.get(row.secretRef).catch(() => undefined);
      return secret && (!beforeSend || beforeSend()) ? conn.dm(secret, me, text) : false;
    },
    discordLinked: (ownerId) => {
      const ops = store.listAllActiveAgents().find((a) => a.ownerId === ownerId && a.ops);
      return !!(ops && store.getChannelForAgent(ops.id, 'discord') && store.memberIdentities(ops.id, ownerId).discord && connectorFor('discord')?.dm);
    },
    ...(deps.pushFetch ? { fetchImpl: deps.pushFetch } : {}),
    log: (event, detail) => deps.log(event, detail),
  };
  const opsPush = createOpsPush(opsPushDeps);
  const taskNotePush = createOpsPush({ ...opsPushDeps, perHour: TASK_NOTES_PER_HOUR });
  const ownerNoteReach = (ownerId: string): boolean => {
    const ops = store.listAllActiveAgents().find((a) => a.ownerId === ownerId && a.ops);
    if (!ops) return false;
    if (store.getChannelForAgent(ops.id, 'telegram') && opsPushDeps.chatId(ownerId)) return true;
    return opsPushDeps.discordLinked?.(ownerId) === true;
  };
  return {
    ownerChat, tellUsageSpike, opsPush, taskNotePush, ownerNoteReach,
    chatReaches: (ownerId, agentId) => ownerChatRoutes(ownerChat, ownerId, agentId).length > 0,
    notifyMachineOwner(headline, detail) {
      const owner = store.machineOwners()[0];
      if (owner) void opsPush.waiting(owner, headline, detail, { note: true });
    },
  };
}

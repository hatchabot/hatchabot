import { ownerChatRoutes, tellOwner, type OwnerChatDeps } from '../../channels/notify.js';
import type { ChannelConnector } from '../../channels/connector.js';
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
  /** Whether such a note has a way to the owner: their Hatchabot agent's Telegram bot with them linked on it, their Discord DM fallback, or Slack when explicitly selected. */
  ownerNoteReach(ownerId: string, kind?: 'telegram' | 'slack'): boolean;
}

export interface OwnerNotesDeps {
  store: Store;
  secrets: SecretStore;
  /** How a message goes out (ApiDeps.pushFetch; the real fetch when unset). */
  pushFetch?: typeof fetch;
  /** A chat app's connector, for its direct message (the channels service's). */
  connectorFor: (kind: 'discord' | 'slack') => Pick<ChannelConnector, 'dm'> | undefined;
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
      return conn?.dm?.bind(conn);
    },
  };
  const tellUsageSpike = (ownerId: string, agent: Agent, text: string) => tellOwner(ownerChat, ownerId, agent.id, text);
  function managerDm(ownerId: string, kind: 'discord' | 'slack') {
    const ops = store.listAllActiveAgents().find(a => a.ownerId === ownerId && a.ops);
    if (!ops) return;
    const seat = store.getMembership(ops.id, ownerId);
    if (seat?.role !== 'owner' || seat.status !== 'active') return;
    const row = store.getChannelForAgent(ops.id, kind);
    const me = store.memberIdentities(ops.id, ownerId)[kind];
    const dm = ownerChat.dmFor(kind);
    if (row && me && dm) return { row, me, dm };
  }
  async function sendManagerDm(kind: 'discord' | 'slack', ownerId: string, text: string, beforeSend?: () => boolean) {
    const route = managerDm(ownerId, kind);
    if (!route) return false;
    const secret = await secrets.get(route.row.secretRef).catch(() => undefined);
    const current = () => {
      const now = managerDm(ownerId, kind);
      return now?.row.id === route.row.id && now.row.secretRef === route.row.secretRef && now.row.accountId === route.row.accountId && now.me === route.me;
    };
    if (!secret || !current()) return false;
    return route.dm(secret, route.me, text, () => current() && (beforeSend?.() ?? true));
  }
  const opsPushDeps: OpsPushDeps = {
    botToken: async (ownerId) => {
      const ops = store.listAllActiveAgents().find((a) => a.ownerId === ownerId && a.ops);
      const row = ops && store.getChannelForAgent(ops.id, 'telegram');
      if (!ops || !row) return;
      const token = await secrets.get(row.secretRef).catch(() => undefined);
      const now = store.getChannelForAgent(ops.id, 'telegram');
      return store.getAgent(ops.id)?.ownerId === ownerId && now?.id === row.id &&
        now.accountId === row.accountId && now.secretRef === row.secretRef ? token : undefined;
    },
    chatId: (ownerId) => {
      const ops = store.listAllActiveAgents().find((a) => a.ownerId === ownerId && a.ops);
      // The owner's OWN Telegram on that agent: never a member's.
      return ops
        ? store.listMemberships(ops.id).find((m) => m.userId === ownerId && m.role === 'owner' && m.status === 'active')?.channelUserId
        : undefined;
    },
    appUrl: () => deps.appUrl(),
    sendDiscord: (owner, text, beforeSend) => sendManagerDm('discord', owner, text, beforeSend),
    discordLinked: owner => !!managerDm(owner, 'discord'),
    sendSlack: (owner, text, beforeSend) => sendManagerDm('slack', owner, text, beforeSend),
    slackLinked: owner => !!managerDm(owner, 'slack'),
    ...(deps.pushFetch ? { fetchImpl: deps.pushFetch } : {}),
    log: (event, detail) => deps.log(event, detail),
  };
  const opsPush = createOpsPush(opsPushDeps);
  const taskPush = createOpsPush({ ...opsPushDeps, perHour: TASK_NOTES_PER_HOUR });
  const taskNotePush: OpsPush = { waiting: (owner, headline, detail, opts) =>
    taskPush.waiting(owner, headline, detail, { ...opts, destination: opts?.destination ?? 'telegram' }) };
  const ownerNoteReach = (ownerId: string, kind: 'telegram' | 'slack' = 'telegram'): boolean => {
    if (kind === 'slack') return !!managerDm(ownerId, kind);
    const ops = store.listAllActiveAgents().find((a) => a.ownerId === ownerId && a.ops);
    if (!ops) return false;
    return !!(store.getChannelForAgent(ops.id, 'telegram') && opsPushDeps.chatId(ownerId)) || !!managerDm(ownerId, 'discord');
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

/**
 * Spare Discord bots: parked tokens, ready for the next agent.
 *
 * Making a Discord bot is a manual trip through the developer portal, and a
 * bot has an identity people already know (its name, the servers it is in).
 * Until now removing Discord from an agent threw the token away, so moving a
 * bot to another agent meant Reset Token and paste again. A parked bot keeps
 * its token (under `discord-pool/<applicationId>`), its servers and its
 * warnings, and an agent's Set up… offers it before asking for a token.
 * Parked under the agent's owner unless donated to the house (owner_id null),
 * like the Telegram pool (Chris, 2026-09-25).
 */
import { mayNameWearer, type WearerViewer } from '../../domain/botWearer.js';
import type { Channel, DiscordBotRow } from '../../domain/types.js';
export type { DiscordBotRow } from '../../domain/types.js';
import type { SecretStore } from '../../secrets/secretStore.js';
import type { Store } from '../../store/store.js';

export const discordPoolRef = (applicationId: string) => `discord-pool/${applicationId}`;
/** Where a parked bot's secret lives: one namespace per app. Slack's holds both tokens as JSON. */
export const poolRef = (kind: 'discord' | 'slack', applicationId: string) => `${kind}-pool/${applicationId}`;


/**
 * Park an agent's Discord bot: its token moves from the agent's secret to the
 * pool's, and the row remembers what the last check knew. Best-effort by
 * contract — a caller that cannot park still removes the channel — but a
 * failure is thrown so the caller can fall back to deleting the token.
 */
export async function parkDiscordBot(
  deps: { store: Store; secrets: SecretStore },
  ownerId: string,
  row: Channel,
  opts: { archivedFor?: string } = {},
): Promise<DiscordBotRow> {
  const st = (row.settings ?? {}) as Record<string, unknown>;
  const kind = row.kind === 'slack' ? 'slack' : 'discord';
  // Whom it served: the people linked to the departing agent on that app, so
  // the next agent's lease can mark the seam for them (Telegram's rule).
  const priorChatIds = deps.store
    .listMemberships(row.agentId)
    .filter((m) => m.status === 'active')
    .map((m) => deps.store.memberIdentities(row.agentId, m.userId)[kind])
    .filter((id): id is string => !!id)
    .slice(0, 64);
  const token = await deps.secrets.get(row.secretRef);
  const ref = poolRef(kind, row.accountId);
  await deps.secrets.put(ref, token);
  // Taken from the shared pool → returned to it. Without this, a house bot
  // became the private bot of whoever used it last (2026-09-25).
  const fromShared = st.pooledShared === true;
  const parked: DiscordBotRow = {
    applicationId: row.accountId,
    botUserId: typeof st.botUserId === 'string' ? st.botUserId : undefined,
    botName: typeof st.botName === 'string' ? st.botName : undefined,
    secretRef: ref,
    ownerId: fromShared ? null : ownerId,
    servers: Array.isArray(st.servers) ? (st.servers as DiscordBotRow['servers']) : [],
    warnings: Array.isArray(st.warnings) ? (st.warnings as string[]) : [],
    addToServerUrl: typeof st.addToServerUrl === 'string' ? st.addToServerUrl : undefined,
    checkedAt: typeof st.checkedAt === 'string' ? st.checkedAt : undefined,
    addedAt: new Date().toISOString(),
    priorChatIds,
    archivedFor: opts.archivedFor,
    kind,
  };
  deps.store.upsertDiscordBot(parked);
  if (row.secretRef !== ref) await deps.secrets.delete(row.secretRef).catch(() => {});
  return parked;
}

/** Who is shown a parked bot: the naming rule's viewer (`wearerViewer`), their account, and whether the app renames its bots. */
export interface PoolViewer extends WearerViewer {
  /** The viewer's account. */
  me: string;
  /** Whether the viewer owns that agent (not a member: `Store.accessRole` is 'owner'); only its owner and the machine owner are told a house bot's server names. */
  owns(agentId: string): boolean;
  /** The app renames a bot taken from the pool for the agent that wears it (its connector's `rename`: Discord's, not Slack's). */
  renamesBots: boolean;
}

/**
 * What the app may see of a parked bot: never the token. A house bot is
 * listed to every account, so what it says of the agents that wore it is
 * held to the one naming rule (mayNameWearer, src/domain/botWearer.ts;
 * HB-1749). Its last wearer is known, as far as the row goes, only as the
 * agent it is kept for (`archivedFor`); otherwise that wearer is the machine
 * owner's alone to be told of.
 * - `archivedFor`: its id to whom may see that agent (its owner, its
 *   members, the machine owner); `true` to anyone else, kept and no more (the
 *   page and the CLI ask only whether it is set).
 * - `botName`: a lease renamed it for its agent (renameChannelBot) and a
 *   park keeps that name, so an app that renames its bots has a house bot's
 *   name told only to whom its last wearer may be named; anyone else is shown
 *   none (the page shows the bot's id), as the row keeps no name from before
 *   a lease. A Slack app is not renamed: its name is its own.
 * - `servers`: the servers (Slack: channels) the bot is in, put there by the
 *   agents that wore it (Add to a server, an invite) and kept by a park and a
 *   re-check: their names only to that agent's owner and the machine owner
 *   (a member is shown none of a live agent's, HB-1696), Slack's as Discord's; anyone else is
 *   given their ids alone (`{ id }`), which the page and the CLI show in
 *   their place (HB-1747 review 1).
 * A bot a person parked is only their own agents' to take, and only they and
 * the machine owner are shown it: whole.
 */
export function publicDiscordBot(b: DiscordBotRow, viewer: PoolViewer) {
  const own = b.ownerId !== null;
  const wearerNamed = mayNameWearer(b.archivedFor, viewer);
  const named = own || !viewer.renamesBots || wearerNamed;
  const placesNamed = own || viewer.ownsMachine || (!!b.archivedFor && viewer.owns(b.archivedFor));
  return {
    applicationId: b.applicationId,
    ...(named ? { botName: b.botName } : {}),
    servers: placesNamed ? b.servers : b.servers.map(({ id }) => ({ id })),
    warnings: b.warnings,
    addToServerUrl: b.addToServerUrl,
    checkedAt: b.checkedAt,
    addedAt: b.addedAt,
    shared: b.ownerId === null,
    mine: b.ownerId === viewer.me,
    archivedFor: b.archivedFor && !wearerNamed ? true as const : b.archivedFor,
    kind: b.kind ?? 'discord',
  };
}

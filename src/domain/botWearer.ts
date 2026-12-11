import type { Agent } from './types.js';

/** How a refusal names an agent whose name is not the reader's to be told. */
export const ANOTHER_AGENT = 'another agent on this machine';

/**
 * Who is told an agent's name: whether they set this machine up, and
 * whether they may see a given agent at all (their own, or one they are an
 * active member of: `Store.accessRole`). Made by `wearerViewer`.
 */
export interface WearerViewer {
  ownsMachine: boolean;
  sees(agentId: string): boolean;
}

/** The viewer `me` is, from the store's roles (`Store.accessRole`: an agent's owner, or an active member; a deleted agent is nobody's). */
export function wearerViewer(roles: { accessRole(agentId: string, userId: string): unknown }, me: string, ownsMachine: boolean): WearerViewer {
  return { ownsMachine, sees: (agentId) => !!roles.accessRole(agentId, me) };
}

/**
 * May a viewer be told the name of the agent that wears a bot, or wore it
 * last (a lease renames a pool bot to its agent, so a bot's own name can be
 * that agent's)? When they may see that agent anyway: it is their own, they
 * are one of its members, or they own this machine, who is shown every
 * agent. The one rule for each roster and refusal that could name it: GET
 * /v1/pool's `leasedTo`, the Slack and Discord pools (`publicDiscordBot`),
 * the Telegram re-check and the refusals (`wearerWords`). `wearerId`
 * undefined: the wearer is not known (a free house bot's last wearer is not
 * kept), so the machine owner alone (HB-1748, HB-1749).
 */
export function mayNameWearer(wearerId: string | undefined, viewer: WearerViewer): boolean {
  return viewer.ownsMachine || (wearerId !== undefined && viewer.sees(wearerId));
}

/**
 * The agent that wears a bot, as a refusal names it to someone who asked
 * about that bot (HB-1744 review): by its name to whom `mayNameWearer` lets
 * see it (its owner, its members, the machine owner); to anyone else
 * "another agent on this machine". A bot's token in hand does not buy
 * another owner's agent names, which GET /v1/pool withholds (HB-0036). The
 * viewer is the caller, or, where a step has no caller, the owner of the
 * agent it runs for (its routes are its owner's). `named` words a name that
 * may be shown: quoted, by default. Slack's and Discord's connect and park
 * (botChanges.ts connectApp, spareBots.ts park) keep their own rule, which
 * names the caller's own agent only.
 */
export function wearerWords(
  wearer: Pick<Agent, 'id' | 'name'>,
  viewer: WearerViewer,
  named: (name: string) => string = (name) => `"${name}"`,
): string {
  return mayNameWearer(wearer.id, viewer) ? named(wearer.name) : ANOTHER_AGENT;
}

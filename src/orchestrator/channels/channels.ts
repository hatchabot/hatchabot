import { stopEach } from '../../util/appShutdown.js';
import { createBotChanges, type BotChanges, type BotChangesDeps } from './botChanges.js';
import { createChatBots, type ChatBots, type ChatBotsDeps } from './chatBots.js';
import { createKnocks, type Knocks, type KnocksDeps } from './knocks.js';
import { createPairingChanges, type PairingChanges, type PairingDeps } from './pairingChanges.js';
import { createSpareBots, type SpareBots, type SpareBotsDeps } from './spareBots.js';

/**
 * The channels service (HB-0808):
 * Telegram, Discord and Slack, the chat apps an agent answers on. Five
 * parts:
 *
 *  - `bots` (chatBots.ts): the bots themselves — the Slack and Discord
 *    connectors, a bot's name, the messages its people get from this
 *    machine, a parked bot taken from the spare pool, an agent stopped
 *    before its bot is handed on, and every bot this server holds a token
 *    for. State of its own, and a timer;
 *  - `knocks` (knocks.ts): the people asking to talk to an agent (pairing
 *    requests), which of them the owner hears about, and the agent's door.
 *    State of its own, and a timer;
 *  - `changes` (botChanges.ts): what changes an agent's bots in more than one
 *    step (a bot added, swapped for another, pointed at its rooms or taken
 *    away), under the agent's reservation, with the answer the route sends
 *    (HB-1621). No state of its own;
 *  - `spares` (spareBots.ts): the spare pools, Telegram's and the Slack and
 *    Discord one: a bot parked, asked about again and taken out, and what a
 *    person is shown of them, with the answer the route sends (HB-1621). No
 *    state of its own;
 *  - `pairing` (pairingChanges.ts): a knock let in, and whether anyone may
 *    knock, with the answer the route sends (HB-1621). Its one piece of
 *    state is a lock held while a request runs (`knockChanges`).
 *
 * Built once per process (`registerRoutes` in src/api/routes.ts) and handed
 * to the route files on the shared context (`ctx.channels`). Nothing here
 * knows about HTTP: a route reads its request, asks this, and words the
 * answer. `stop()` ends the timers of `bots` and `knocks`.
 *
 * The Telegram provisioner itself (pool, pasted tokens: src/channels/) and
 * what a person may be let in by (orchestrator/members/members.ts, claim.ts) are
 * their own modules; this is what the API built on them.
 */
export interface Channels {
  bots: ChatBots;
  knocks: Knocks;
  changes: BotChanges;
  spares: SpareBots;
  pairing: PairingChanges;
  /** End the timers (the bot names owed, the pairing sweep): at shutdown. */
  stop(): void;
}

/** What the service needs from the process it runs in. Functions only, so a test hands it fakes. */
export type ChannelsDeps = ChatBotsDeps & KnocksDeps & BotChangesDeps & SpareBotsDeps & PairingDeps;

export function createChannels(deps: ChannelsDeps, connectors?: Pick<ChatBots, 'connectorFor' | 'connectorList'>): Channels {
  const bots = createChatBots(deps, connectors);
  const knocks = createKnocks(deps);
  const changes = createBotChanges(deps, bots);
  const spares = createSpareBots(deps, bots);
  const pairing = createPairingChanges(deps, knocks);
  return {
    bots, knocks, changes, spares, pairing,
    stop: () => { stopEach(() => bots.stop(), () => knocks.stop()); },
  };
}

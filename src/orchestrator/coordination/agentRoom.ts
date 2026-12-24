import { envSettings } from '../../config/envCatalog.js';
import type { Store } from '../../store/store.js';

export interface AgentRoom {
  liveAgents: number;
  accountCap: number;
  /** null when no limit applies. */
  remainingAgents: number | null;
  problem?: string;
}

/** How many of the requested places fit. Admission asks for one, posture for all.
 * Only consult the owner's exemption if a personal ceiling would limit the answer. */
export function agentRoom(store: Pick<Store, 'listAgents' | 'countLiveAgents'>, ownerId: string, machineOwner: () => boolean,
  held = 0, totalHeld = 0, requested = Infinity): AgentRoom {
  const liveAgents = store.listAgents(ownerId).filter(a => a.state !== 'ARCHIVED').length;
  const used = liveAgents + held;
  const accountCap = envSettings.maxAgentsPerAccount.read();
  const memberCap = envSettings.maxAgentsPerMember.read();
  const totalCap = envSettings.maxAgentsTotal.read();
  const available = (cap: number, taken: number) => cap > 0 ? Math.max(0, Math.ceil(cap - taken)) : Infinity;
  const accountRoom = available(accountCap, used);
  const memberRoom = available(memberCap, used);
  let remaining = Math.min(requested, accountRoom, memberRoom);
  let problem: string | undefined;
  if (remaining < requested && machineOwner()) remaining = requested;
  else if (accountRoom === 0) problem = `You've reached the limit of ${accountCap} agents on this server. Delete one first.`;
  else if (memberRoom === 0) problem = `Members may run up to ${memberCap} agents on this server. Delete one first, or ask the host owner.`;
  if (totalCap > 0) {
    remaining = Math.min(remaining, available(totalCap, store.countLiveAgents() + totalHeld));
    if (!remaining && !problem) problem = `This server is at its capacity of ${totalCap} agents. Ask the host owner to free one up.`;
  }
  return { liveAgents, accountCap, remainingAgents: Number.isFinite(remaining) ? remaining : null, problem };
}

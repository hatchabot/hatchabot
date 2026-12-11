import type { Host } from '../../domain/types.js';
import type { RuntimeProvider } from '../../providers/provider.js';
import type { Store } from '../../store/store.js';
import { whileBusy } from '../coordination/busy.js';

/** A restart owed only to the same manager container on the same machine. */
interface ToolsRestart { hostId: string; runtimeRef: string }
const HOLD = 'ops-tools-restart';

/**
 * Refresh the tool list a manager reads only when its gateway starts. Keep
 * the restart on disk before stopping it (HB-1478): after a process exits,
 * reconcile may correctly record STOPPED, but the next boot still owes a
 * start. An owner's Stop, a budget pause or a machine drain takes it over.
 * `force`: restart a running manager even when it has this tool list
 * already: its gateway may have asked for it while the door was closed (the
 * boot's door opened only once Docker answered, after Docker had started
 * the manager: HB-1718).
 */
export async function refreshOpsAgentTools(
  store: Store,
  providerFor: (host: Host) => RuntimeProvider | undefined,
  agentId: string,
  toolsKey: string,
  opts: { force?: boolean } = {},
): Promise<boolean> {
  return whileBusy(agentId, 'ops-tools-restart', async () => {
    const agent = store.getAgent(agentId);
    let kept = store.agentHold(agentId, HOLD);
    let owed: ToolsRestart | undefined;
    if (kept) {
      try { owed = JSON.parse(kept); } catch { /* invalid intent cannot start a container */ }
    }
    if (!agent?.ops || !agent.runtimeRef || agent.hibernatedAt || agent.migratedTo
      || !['RUNNING', 'STOPPED'].includes(agent.state)
      || (kept && (owed?.runtimeRef !== agent.runtimeRef || owed?.hostId !== agent.hostId))) {
      if (kept) store.clearAgentHold(agentId, HOLD, kept);
      return false;
    }
    // A deliberate stopped state with no owed restart is never started here.
    if (!kept && (agent.state !== 'RUNNING' || (!opts.force && store.appliedAppVersion(agentId) === toolsKey))) return false;
    if (store.activeOperationFor(agentId)) return false;
    const host = store.getHost(agent.hostId);
    const provider = host && providerFor(host);
    if (!provider) return false;
    const status = await provider.status(agent.runtimeRef);
    const now = store.getAgent(agentId);
    // Even a caller outside the lifecycle reservation cannot make this apply
    // an old intent to a replaced runtime or after a newer Stop took it over.
    if (!now || now.hostId !== agent.hostId || now.runtimeRef !== agent.runtimeRef || now.state !== agent.state
      || store.agentHold(agentId, HOLD) !== kept) return false;
    if (status.phase !== 'running' && !(kept && status.phase === 'stopped')) return false;
    if (!kept) {
      kept = JSON.stringify({ hostId: agent.hostId, runtimeRef: agent.runtimeRef } satisfies ToolsRestart);
      store.setAgentHold(agentId, HOLD, kept);
    }
    if (status.phase === 'running') await provider.stop(agent.runtimeRef);
    await provider.start(agent.runtimeRef);
    // The applied marker and release of the intent commit together. A final
    // write failure leaves the restart owed and safely repeatable next boot.
    store.transact(() => {
      store.setAgentState(agentId, 'RUNNING');
      store.setAppliedAppVersion(agentId, toolsKey);
      store.clearAgentHold(agentId, HOLD, kept);
    });
    return true;
  });
}

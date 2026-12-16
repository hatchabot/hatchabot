import { channelMediaLimitKey } from '../../openclaw/compatibility.js';
import type { Agent } from '../../domain/types.js';
import { filesMb, type ChannelKindForFiles } from '../../domain/filesLimit.js';
import type { RuntimeProvider } from '../../providers/provider.js';
import type { Store } from '../../store/store.js';
import { inChannelConfigTurn } from '../members/members.js';

/**
 * An agent's file ceiling on each of its chat apps, set live (OpenClaw
 * hot-reloads it; a stopped agent's volume is edited). In the agent's limits
 * turn, and read as it is once that comes: a fleet default's pass, holding an
 * agent read before its wait for the agents ahead, wrote the default over a
 * ceiling of its own saved meanwhile (HB-0917). Each write in the agent's
 * turn at its chat apps' section of openclaw.json too: the CLI writes the
 * whole file back, and landing in the middle of a member's removal it put
 * the removed person back on the agent's allowFrom (HB-1554). Where it runs,
 * and how, read once its turn comes: stopped, rebuilt or moved while it
 * waited, it wrote to the container it ran on before. `skipped`: it had
 * nothing to write to (being set up, rebuilt, moved or deleted, then or in
 * its turn), which says nothing of its machine: a fleet default's pass read a
 * skip as a runner it could not reach, and passed the runner's other agents
 * by (HB-1554 review).
 *
 * Asked by PATCH /v1/agents/:id (the agent edits service), a fleet default
 * (the machine settings service) and the schedules' quick pass. It was a
 * function of `registerRoutes` (src/api/routes.ts) until HB-1619; no state.
 */
export type ApplyFilesCap = (agent: Agent, only?: ChannelKindForFiles) => Promise<{ applied: number; gone: boolean; skipped?: true }>;

export interface FilesCapDeps {
  store: Store;
  providerFor: (hostId: string) => RuntimeProvider;
  trace: (agentId?: string) => (event: string, detail: Record<string, unknown>) => void;
  /** The agent's limits turn (the agent settings service's). */
  inLimitsTurn: <T>(agentId: string, fn: () => Promise<T>) => Promise<T>;
}

export function createFilesCap(deps: FilesCapDeps): ApplyFilesCap {
  const { store, providerFor, trace, inLimitsTurn } = deps;
  const applyFilesCap: ApplyFilesCap = (agent, only) => inLimitsTurn(agent.id, async () => {
    const a = store.getAgent(agent.id);
    if (!a?.runtimeRef || (a.state !== 'RUNNING' && a.state !== 'STOPPED')) return { applied: 0, gone: false, skipped: true as const };
    const provider = providerFor(a.hostId);
    let n = 0, gone = false, moved = false, failed = false;
    for (const kind of new Set(store.listChannelsForAgent(a.id).map((c) => c.kind))) {
      if (kind !== 'telegram' && kind !== 'discord' && kind !== 'slack') continue;
      if (only && kind !== only) continue;
      const key = channelMediaLimitKey(kind);
      const mb = String(filesMb(kind, a.filesMaxMb));
      const res = await inChannelConfigTurn(store, a.id, async () => {
        const now = store.getAgent(a.id);
        if (!now?.runtimeRef || (now.state !== 'RUNNING' && now.state !== 'STOPPED') || now.hostId !== a.hostId) return 'moved' as const;
        return now.state === 'RUNNING'
          ? provider.exec(now.runtimeRef, ['config', 'set', key, mb])
          : provider.execShellOnVolume(now.runtimeRef, `openclaw config set ${key} ${mb} >/dev/null`, { image: now.image ?? undefined });
      }).catch(() => undefined);
      // Being set up, rebuilt, moved or deleted meanwhile: the build writes the ceiling from the setting.
      if (res === 'moved') { moved = true; continue; }
      if (res?.code === 0) n++;
      else {
        failed = true;
        // Its one agent's loss, not a machine that is asleep (HB-0373).
        gone ||= res?.volumeMissing === true;
        trace(a.id)('files.cap_failed', { kind, error: String(res?.stderr ?? 'no answer').slice(0, 200) });
      }
    }
    return { applied: n, gone, ...(moved && !n && !failed ? { skipped: true as const } : {}) };
  });
  return applyFilesCap;
}

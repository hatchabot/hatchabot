import type { createLifecycleStop } from '../../orchestrator/lifecycle/agentLifecycle.js';
import { priorPoolChatIds } from '../../orchestrator/channels/chatBots.js';
import { createAutoRebuilds, type AutoRebuildsDeps } from '../../orchestrator/lifecycle/autoRebuilds.js';
import { createRebuildQueue, type RebuildQueueDeps } from '../../orchestrator/lifecycle/rebuildQueue.js';
import type { ApiDeps } from '../apiDeps.js';
import type { AppShutdown } from '../../util/appShutdown.js';

type RebuildServiceDeps = Omit<RebuildQueueDeps, 'channel' | 'priorChatIdsOf'>
  & Pick<AutoRebuildsDeps, 'activityEvidence' | 'sweepEveryMs' | 'switchPendingFor' | 'warn'>
  & { channel: ApiDeps['channel']; shutdown: AppShutdown; lifecycleStop: ReturnType<typeof createLifecycleStop> };

/** Provisioning needs embedder credentials. Switching engines can in turn queue a rebuild. */
export function buildRebuildServices({
  lifecycleStop, shutdown, store, operations, secrets, providerFor, trace, channel, deleting, runPendingApp, browsersNow, logError,
  embedder, opsDoor, switchPendingFor, warn, activityEvidence, sweepEveryMs,
}: RebuildServiceDeps) {
  const queue = createRebuildQueue({
    store, operations, secrets, providerFor, trace, channel, deleting, runPendingApp, browsersNow, logError,
    priorChatIdsOf: (username) => priorPoolChatIds(channel, username),
    embedder, opsDoor,
  });
  lifecycleStop.add({ queue });
  const { isInFlight } = queue;
  const rebuilds = createAutoRebuilds({
    shutdown, store, providerFor, trace, kickRebuild: (id) => queue.kickRebuild(id), isInFlight, activityEvidence, sweepEveryMs, warn,
    queueAtOnce: queue.atOnce, queueCounts: queue.counts, setQueueAtOnce: queue.setAtOnce,
    switchPendingFor,
  });
  lifecycleStop.add({ rebuilds });
  return { queue, rebuilds };
}

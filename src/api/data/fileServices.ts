import { createAgentDefinition } from '../../orchestrator/definition/agentDefinition.js';
import { createDocsSync } from '../../orchestrator/files/docsSync.js';
import { createFiles, type FilesDeps } from '../../orchestrator/files/files.js';
import type { AppShutdown } from '../../util/appShutdown.js';

type FileServiceDeps = FilesDeps
  & { shutdown: AppShutdown; stopped: AbortSignal };

/** Apps, definition edits and managed docs all write through the same file turns. */
export function buildFileServices({
  store, providerFor, trace, agentGone, isArchiving, fileMaxBytes,
  shutdown, stopped,
}: FileServiceDeps) {
  const files = createFiles({ store, providerFor, trace, agentGone, isArchiving, fileMaxBytes });
  shutdown.stopServices({ files });
  const { withAgentsMdTurn, withCoreFilesTurn, freshRunning } = files.turns;
  const docsSync = createDocsSync({ store, providerFor, trace, withAgentsMdTurn, stopped });
  const { syncDocsHeld } = docsSync;
  const definition = createAgentDefinition({ store, providerFor, trace, withCoreFilesTurn, freshRunning, syncDocsHeld: (a) => syncDocsHeld(a) });
  return { files, docsSync, definition };
}

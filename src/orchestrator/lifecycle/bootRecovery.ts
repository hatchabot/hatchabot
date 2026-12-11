import type { Store } from '../../store/store.js';
import { sixAtATimeWhenReady } from '../../util/queues.js';
import type { UpWait } from '../coordination/afterRestart.js';
import type { DocsSync } from '../files/docsSync.js';
import type { AfterStart } from './afterStart.js';
import type { ResumingOperations } from './operationsResume.js';

interface BootRecoveryDeps {
  store: Pick<Store, 'listAllActiveAgents' | 'agentHolds' | 'listAppPendingAgents' | 'getAgent'>;
  bootUpWait: UpWait;
  logError(detail: object, message: string): void;
  recordCutOffPauses(): void;
  resumePendingJoins(): void;
  resumeContacts(): void;
  startOperations(): ResumingOperations;
  resumeSettings(settledFor?: ResumingOperations['settledFor']): Promise<void>;
  resumeKnockDoors(settledFor: ResumingOperations['settledFor'] | undefined, wait: UpWait): void;
  handoversCutOff(): void;
  afterStart: Pick<AfterStart, 'owedAfterStart' | 'resumeOwedStart'>;
  resumeDocs: DocsSync['resumeOwed'];
  resumeAnsweredSteps(): Promise<unknown>;
  runPendingApp(agentId: string): Promise<unknown>;
}

/** After the first reconcile, take up the work a previous process left on disk. */
export async function resumeBootOperations(deps: BootRecoveryDeps): Promise<void> {
  const { store, logError, bootUpWait } = deps;
  // What the last process had still to put on a container for an agent's
  // class, model or memory limits (HB-0809, deps.resumeSettings): once that
  // agent's own operations are settled (a rebuild put back in the queue
  // writes the model itself), not every agent's (HB-0839), beside the
  // rest of this pass, and whether or not settling them failed. It never
  // rejects.
  let settingsResumed: Promise<void> | undefined;
  let pass: ResumingOperations | undefined;
  // A budget's pause an earlier process stopped its agent for and never
  // recorded: recorded first, so a start an operation still owes the
  // agent is the pause's, not run below (HB-0835 review). The first
  // budget pass comes too late for that. If settlement fails the durable
  // hold still defers that agent's automatic starts while others recover.
  try { deps.recordCutOffPauses(); } catch (err) { logError({ err: String(err) }, 'cut-off budget pauses could not be recorded'); }
  // A join to an agent that was not running waits for its next start,
  // wake or rebuild: watched again, as the last process did, whatever
  // settling the operations below comes to (HB-0992).
  try { deps.resumePendingJoins(); } catch (err) { logError({ err: String(err) }, 'pending joins could not be taken up'); }
  // Every other watch for a first message the last process had under way
  // (a new agent's owner, an import's, a Telegram attached, a reopened
  // door): watched again for the time it had left, with the ids it never
  // claims (HB-0838). It lived only in memory over its stored window.
  try {
    deps.resumeContacts();
  } catch (err) { logError({ err: String(err) }, 'first-contact watches could not be taken up'); }
  // A start cut off by the restart (HB-0833): Start records RUNNING, then
  // what follows a start runs in the background (clearPinsWhenUp), and
  // reconcile marks a container it finds running as RUNNING without it.
  // What of that is owed is on the record (a Google account or a repo
  // source removed while it was stopped, its rebuild hook, tasks still to
  // add): each agent running at this start with any of it has what
  // follows a start run now, once its own operations are settled, as its
  // next start would. Not every agent: it is several calls each.
  const runningAtBoot = store.listAllActiveAgents().filter((a) => a.state === 'RUNNING' && !!a.runtimeRef && !a.migratedTo && deps.afterStart.owedAfterStart(a));
  // A sync of an agent's managed AGENTS.md sections asked for and not run
  // when the process ended (HB-0834: an operator profile's push to every
  // running agent, a peer or an account changed): run now, once its own
  // operations are settled. One not running now gets its sections from
  // its next setup or rebuild, as one stopped at the change does.
  const docsOwed = store.agentHolds('docs-sync');
  try { pass = deps.startOperations(); } finally { settingsResumed = deps.resumeSettings(pass?.settledFor); }
  const { settledFor } = pass;
  // A door to open once its agent is free ("Anyone can knock" turned on
  // while a change held it), whose wait the restart cut off: opened once
  // the agent's own operations are settled and its container is up (HB-1264).
  try { deps.resumeKnockDoors(settledFor, bootUpWait); } catch (err) { logError({ err: String(err) }, 'doors to open could not be taken up'); }
  // A bot handover that stopped a running agent and never reached its rebuild: said on the agent (HB-1481).
  try { deps.handoversCutOff(); } catch (err) { logError({ err: String(err) }, 'bot handovers cut off could not be looked for'); }
  // Six agents at a time, each once its own operations are settled.
  const afterStartOwed = sixAtATimeWhenReady(runningAtBoot, (was) => settledFor(was.id), deps.afterStart.resumeOwedStart)
    .catch((err: unknown) => { logError({ err: String(err) }, 'what follows a start could not be taken up'); });
  // Each once its own operations are settled, on a container that is up (docsSync.ts).
  const docsSynced = deps.resumeDocs(docsOwed, settledFor, bootUpWait)
    .catch((err: unknown) => { logError({ err: String(err) }, 'owed AGENTS.md syncs could not be taken up'); });
  await pass.all;
  // A bot-token step answered before the restart: its setup runs now,
  // with the token held on disk (the setup and rebuild queue's).
  await deps.resumeAnsweredSteps();
  // An app waiting for its agent's setup (a new agent "from a repo") went
  // in only when that setup finished in this process: one whose setup
  // ended before a restart (or was settled by it) goes in now.
  for (const id of store.listAppPendingAgents()) {
    if (store.getAgent(id)?.state === 'RUNNING') await deps.runPendingApp(id).catch(() => {});
  }
  await settingsResumed;
  await afterStartOwed;
  await docsSynced;
}

import type { Agent } from '../../domain/types.js';
import type { Store } from '../../store/store.js';
import { semaphore } from '../../util/queues.js';
import type { UpWait } from '../coordination/afterRestart.js';
import type { DocsSync } from '../files/docsSync.js';
import type { AfterStart } from './afterStart.js';
import { RECOVERY_AT_START, type ResumingOperations } from './operationsResume.js';

interface BootRecoveryDeps {
  store: Pick<Store, 'listAllActiveAgents' | 'agentHolds' | 'listAppPendingAgents' | 'getAgent'>;
  bootUpWait: UpWait;
  logError(detail: object, message: string): void;
  settleOwnerStarts(): Promise<string[]>;
  recordCutOffPauses(): void;
  resumePendingJoins(): void;
  resumeContacts(): void;
  resumeMemberAccess?(settledFor: ResumingOperations['settledFor']): Promise<void>;
  startOperations(): ResumingOperations;
  resumeSettings(settledFor?: ResumingOperations['settledFor']): Promise<void>;
  resumeKnockDoors(settledFor: ResumingOperations['settledFor'] | undefined, wait: UpWait): void;
  handoversCutOff(): void;
  afterStart: Pick<AfterStart, 'owedAfterStart' | 'resumeOwedStart' | 'resumeMarkedStart' | 'holdForPass' | 'runWaitingAppWhenUp'>;
  resumeDocs: DocsSync['resumeOwed'];
  resumeAnsweredSteps(): Promise<unknown>;
  runPendingApp(agentId: string): Promise<unknown>;
}

/**
 * After the first reconcile, take up the work a previous process left on disk.
 * `marked`: the agents a reconcile marked running before this pass began (the
 * start's own, before the routes existed, index.ts), which no one has handed
 * what follows a start (HB-1756). `restarting`: an agent the start is about
 * to restart (a manager for its tools), left to that restart's hand-off,
 * asked as the pass begins and again for one its settle marks running;
 * `restarted`: whether that restart happened, once the start knows
 * (index.ts). None given, each is taken to have. `ownerStartsSettled`
 * releases a refresh waiting to read the outcome of an interrupted Start.
 */
export async function resumeBootOperations(
  deps: BootRecoveryDeps,
  marked: readonly string[] = [],
  restarting: (agentId: string) => boolean = () => false,
  restarted: (agentId: string) => Promise<boolean> = async () => true,
  ownerStartsSettled?: (handoffs: ReadonlyMap<string, Promise<void>>) => void,
): Promise<void> {
  const { store, logError, bootUpWait } = deps;
  const holds = RECOVERY_AT_START.holds;
  // What the last process had still to put on a container for an agent's
  // class, model or memory limits (HB-0809, deps.resumeSettings): once that
  // agent's own operations are settled (a rebuild put back in the queue
  // writes the model itself), not every agent's (HB-0839), beside the
  // rest of this pass, and whether or not settling them failed. It never
  // rejects.
  let settingsResumed: Promise<void> | undefined;
  let pass: ResumingOperations | undefined;
  // A start cut off by the restart (HB-0833): Start records RUNNING, then
  // what follows a start runs in the background (clearPinsWhenUp), and
  // reconcile marks a container it finds running as RUNNING without it.
  // What of that is owed is on the record (a Google account or a repo
  // source removed while it was stopped, its rebuild hook, tasks still to
  // add): each agent running at this start with any of it has what
  // follows a start run now, once its own operations are settled, as its
  // next start would. Not every agent: it is several calls each.
  // Read here, in this pass's first, synchronous part, before anything it
  // waits for: from its first wait on, the start (index.ts) hands each agent
  // a reconcile marks running to what follows a start itself, so one marked
  // later and read here too ran it twice (HB-1756 review 1 #2, HB-1717
  // review 1 #2).
  // One marked running before this pass (`marked`, and an owner's Start
  // settled below) has all of what follows a start, as a Start's own: not
  // only what its record owes, which was all it had before (HB-1756). Each
  // once: one also owed is read as marked, not twice.
  // Not one the start is about to restart (`restarting`: a manager whose
  // tool list changed, index.ts): its restart hands it on, and one handed on
  // here as well had it twice, the first on the container being restarted
  // (HB-1756 review 1 #3). Read here too, before that restart can begin.
  // One so left that the restart then does not restart (an operation took
  // it first, the runtime refused, a reservation held it) is handed on as
  // it would have been, once the start says so (`restarted`, below).
  const leftToRestart = new Set(store.listAllActiveAgents().filter((a) => restarting(a.id)).map((a) => a.id));
  const isUp = (a: Agent) => a.state === 'RUNNING' && !!a.runtimeRef && !a.migratedTo;
  /** Each the pass would hand on that is left to the start's restart: as marked (all of it), or for what its record owes. */
  const left = new Map<string, { was: Agent; owed: boolean }>();
  const markedAtBoot: Agent[] = [];
  for (const id of new Set(marked)) {
    const a = store.getAgent(id);
    if (!a || !isUp(a)) continue;
    if (leftToRestart.has(id)) left.set(id, { was: a, owed: false });
    else markedAtBoot.push(a);
  }
  const runningAtBoot: Agent[] = [];
  for (const a of store.listAllActiveAgents()) {
    if (!isUp(a) || left.has(a.id) || markedAtBoot.some((m) => m.id === a.id) || !deps.afterStart.owedAfterStart(a)) continue;
    if (leftToRestart.has(a.id)) left.set(a.id, { was: a, owed: true });
    else runningAtBoot.push(a);
  }
  // A sync of an agent's managed AGENTS.md sections asked for and not run
  // when the process ended (HB-0834: an operator profile's push to every
  // running agent, a peer or an account changed): run now, once its own
  // operations are settled. One not running now gets its sections from
  // its next setup or rebuild, as one stopped at the change does.
  const docsOwed = store.agentHolds('docs-sync');
  // Its owner's Start an earlier process asked the runtime for and never
  // recorded: settled first, against the runtime, as the first budget pass
  // would a minute and a half later (HB-1717), so a Start that took is its
  // owner's, with its pause ended and the starts owed on it taken over,
  // before the cut-off pauses and those starts are looked at. Each runtime's
  // answer is waited for a few seconds at most (BOOT_STATUS_MS). One it
  // marked running was stopped when read above, and has all of what follows
  // a start, as its Start would have (HB-1756): a reconcile cannot mark it
  // meanwhile, as it is already running.
  // Whether the start is about to restart one it marked is asked again once
  // it runs: read stopped above, a manager whose tool list changed was
  // handed on here and then restarted and handed on by the start's refresh,
  // the first perhaps on the container being restarted (HB-1783 (2)). Each
  // the settle may mark is held across it (holdForPass), so one that
  // refresh restarts and hands on before the settle is over is noted, and
  // the pass leaves it (afterStart.ts); each it did not mark is let go after.
  const settling = new Map(store.agentHolds('owner-start').map((h) => [h.agentId, deps.afterStart.holdForPass([h.agentId])] as const));
  try {
    for (const id of await holds['owner-start'].resume(deps)) {
      const a = store.getAgent(id);
      if (!a || !isUp(a) || markedAtBoot.some((x) => x.id === id)) continue;
      if (leftToRestart.has(id) || restarting(id)) { leftToRestart.add(id); left.set(id, { was: a, owed: false }); continue; }
      const owedToo = runningAtBoot.findIndex((x) => x.id === id);
      if (owedToo >= 0) runningAtBoot.splice(owedToo, 1);
      markedAtBoot.push(a);
    }
  } catch (err) { logError({ err: String(err) }, "owners' Starts cut off could not be settled"); } finally {
    for (const [id, free] of settling) if (!left.has(id) && !markedAtBoot.some((x) => x.id === id) && !runningAtBoot.some((x) => x.id === id)) free();
  }
  // Owner Starts are settled. Record a cut-off pause before anything can
  // start its agent again, then restore the outstanding first-message watches.
  for (const rule of Object.values(holds)) {
    if (!('beforeOperations' in rule)) continue;
    try { deps[rule.beforeOperations](); } catch (err) { logError({ err: String(err) }, rule.error); }
  }
  // The agents this pass resumes, held before an operation's resume can hand
  // one on, so it is handed on once (afterStart.ts, holdForPass): each let go
  // at its last check, or here if the operations cannot be resumed.
  // One left to the start's restart is held too, each on its own, until the
  // start says whether it restarted it.
  const letGo = deps.afterStart.holdForPass([...runningAtBoot, ...markedAtBoot].map((a) => a.id));
  const letGoLeft = new Map([...left.keys()].map((id) => [id, deps.afterStart.holdForPass([id])] as const));
  try { pass = deps.startOperations(); } catch (err) {
    letGo();
    for (const free of letGoLeft.values()) free();
    throw err;
  } finally { settingsResumed = deps[holds['model-apply'].resume](pass?.settledFor); }
  const { settledFor } = pass;
  const memberAccess = deps.resumeMemberAccess?.(settledFor)
    .catch(err => logError({ err: String(err) }, 'Member access cleanup is still pending'));
  // A door to open once its agent is free ("Anyone can knock" turned on
  // while a change held it), whose wait the restart cut off: opened once
  // the agent's own operations are settled and its container is up (HB-1264).
  try { deps[holds['knock-door'].resume](settledFor, bootUpWait); } catch (err) { logError({ err: String(err) }, 'doors to open could not be taken up'); }
  // A bot handover that stopped a running agent and never reached its rebuild: said on the agent (HB-1481).
  try { deps[holds['bot-handover'].resume](); } catch (err) { logError({ err: String(err) }, 'bot handovers cut off could not be looked for'); }
  // Six agents at a time, each once its own operations are settled.
  const slots = semaphore(6);
  const inSlot = async (work: () => Promise<void>) => {
    await slots.acquire();
    try { await work(); } finally { slots.release(); }
  };
  const resumeWhenReady = async (was: Agent, resume: AfterStart['resumeOwedStart']) => {
    await settledFor(was.id);
    await inSlot(() => resume(was, inSlot));
  };
  const afterStartOwed = Promise.all([
    ...runningAtBoot.map(was => resumeWhenReady(was, deps.afterStart.resumeOwedStart)),
    ...markedAtBoot.map(was => resumeWhenReady(was, deps.afterStart.resumeMarkedStart)),
  ]).catch((err: unknown) => { logError({ err: String(err) }, 'what follows a start could not be taken up'); });
  // One left to the start's restart: let go once the restart happened (it
  // handed the agent on), else handed on as above once its own operations
  // are settled, which lets it go at its last check (HB-1756). Not waited
  // for: the start says so after its refresh, which may end after this pass.
  const ownerHandoffs = new Map<string, Promise<void>>();
  for (const [id, { was, owed }] of left) {
    const free = letGoLeft.get(id)!;
    const handoff = restarted(id)
      .then(async (yes) => {
        if (yes) { free(); return; }
        await resumeWhenReady(was, owed ? deps.afterStart.resumeOwedStart : deps.afterStart.resumeMarkedStart);
      })
      .catch((err: unknown) => { free(); logError({ agentId: id, err: String(err) }, 'what follows a start could not be taken up'); });
    if (settling.has(id)) ownerHandoffs.set(id, handoff);
  }
  // Publish the per-owner fallback before releasing either tools refresh.
  ownerStartsSettled?.(ownerHandoffs);
  // One left to the start's restart that the pass hands nothing (neither
  // marked nor owed) has its app install, still waiting then, left to that
  // restart too, which hands it on (the last loop below skips it). Not
  // restarted, the install goes in once its own operations are settled and
  // its gateway answers, as what follows a start runs it: it waited for the
  // agent's next start (HB-1783 (1)). A restart that stopped its container
  // and could not start it again leaves the record running; sent then, the
  // install failed for Try again, where the next start would have run it
  // (review 1 #3).
  for (const id of leftToRestart) {
    if (left.has(id)) continue;
    void restarted(id)
      .then(async (yes) => {
        if (yes) return;
        await settledFor(id);
        await inSlot(async () => {
          const a = store.getAgent(id);
          if (a?.state === 'RUNNING' && store.listAppPendingAgents().includes(id)) await deps.afterStart.runWaitingAppWhenUp(a);
        });
      })
      .catch((err: unknown) => { logError({ agentId: id, err: String(err) }, 'a waiting app install could not be taken up'); });
  }
  // Each once its own operations are settled, on a container that is up (docsSync.ts).
  const docsSynced = deps[holds['docs-sync'].resume](docsOwed, settledFor, bootUpWait)
    .catch((err: unknown) => { logError({ err: String(err) }, 'owed AGENTS.md syncs could not be taken up'); });
  await pass.all;
  // A bot-token step answered before the restart: its setup runs now,
  // with the token held on disk (the setup and rebuild queue's).
  await deps.resumeAnsweredSteps();
  // An app waiting for its agent's setup (a new agent "from a repo") went
  // in only when that setup finished in this process: one whose setup
  // ended before a restart (or was settled by it) goes in now. Not one
  // marked running before this pass: what follows its start runs its
  // waiting install, once its gateway answers.
  for (const id of store.listAppPendingAgents()) {
    if (markedAtBoot.some((m) => m.id === id) || leftToRestart.has(id)) continue;
    if (store.getAgent(id)?.state === 'RUNNING') await deps.runPendingApp(id).catch(() => {});
  }
  await settingsResumed;
  await afterStartOwed;
  await docsSynced;
  await memberAccess;
}

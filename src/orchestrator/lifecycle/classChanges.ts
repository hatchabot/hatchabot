import { detachDriftedMember, driftedFrom } from '../../store/classMembership.js';
import { DETACH_BUSY } from '../coordination/classDetach.js';
import { servicePass, type AppShutdown } from '../../util/appShutdown.js';
import { factoryPhases, type FactoryStartup } from '../../util/startPhases.js';
import type { AIProfile, Agent, AgentClass } from '../../domain/types.js';
import { effectiveSwapAllowance } from '../../domain/swap.js';
import type { Store } from '../../store/store.js';
import { keyedLock, semaphore, sixAtATime, underWay } from '../../util/queues.js';
import { agentWorkRefusal } from '../coordination/agentWork.js';
import { snapshotModels } from '../usage/modelLedger.js';
import { CLASS_SOURCE, CLASS_SOURCE_CHEAPEST, machineTz, monthKey } from '../usage/budgets.js';
import { agentWorkState } from '../../store/agentWorkState.js';
import { effectiveModel } from '../../domain/modelRefs.js';
import type { Kept, MemoryLimits } from './memoryLimits.js';
import type { ModelRuntime } from './modelRuntime.js';
import { modelLandsOn, type RuntimeRead } from '../../domain/modelOptions.js';
import type { RuntimeProvider } from '../../providers/provider.js';
import { containerRemade, MACHINE_GONE, IMAGE_UNANSWERED, MODEL_DESTINATION_CHANGED, modelDestinationKey, IMAGE_MOVED_DURING_CHECK, imageMovedOn, keepJudgedImage, keepModelJudgedImage } from '../coordination/judgedImage.js';
import { modelRebuildReason, machineLoginOnly, modelOverrideProblem } from '../../domain/sourceRules.js';

/**
 * Class changes (HB-0807): an edit of a class, its deletion, an agent joining
 * or leaving one, and the tag coming off an agent that drifted from its
 * class. One of the three parts of the agent settings service
 * (agentSettings.ts), which builds it. Only records are written in a class's
 * queue; containers are changed after it, through the other two parts
 * (modelRuntime.ts, memoryLimits.ts).
 *
 * State, each sorted for HB-0809 (docs/architecture.md, "In-memory
 * state, sorted"):
 *  - `classQueues`, one change to a class at a time: an in-process lock.
 *  - `classEditsUnderWay`, the edits of each class from their first check to
 *    the end of their turn, and who waits for them: an in-process lock. What
 *    waits is a detach to decide once the edit is done; that is kept in the
 *    store too (`agent_holds`, 'class-detach'), and one a restart cut off is
 *    taken up by the next start (HB-0820).
 *  - `refusedDetaches`, the agents whose stored detach a decision could not
 *    write. Edits of their class wait for the background retry (HB-1819).
 *  - `detachWaits`, how many such decisions each agent still waits for, per
 *    class: an in-process lock, an `underWay` (its stored mark goes with the
 *    last). Each wait lets go of its own hold as its decision is made.
 *  - `classWrote`, what each agent ran once a class was last written to it:
 *    a cache, read only by a join that retries within one request.
 * Not in memory: a class's model waiting for the image that can run it is
 * in the store (`agent_holds`, 'model-waits-image'), written with the model.
 * An edit's records (the class's row and every member's) are one
 * transaction: a process killed in the middle leaves none of them.
 */

/**
 * What detachClassIfDrifted did: the tag came off (`detached`), will be
 * decided once its class's edit is done ('pending'), or stays. `limits`:
 * those put on now, which its callers wait for before they answer, as the
 * answer says a container that kept its old limits (keptSaid's
 * memoryPending and limitsKept, which the app and the manager's receipt
 * word). Only those: after a rebuild under way, or once a class's edit is
 * done, they go on off the request (HB-0642).
 */
export type Detach = { detached: boolean | 'pending'; limits?: Promise<Kept> };
/**
 * What a class change's turn in its queue hands back: a refusal to send
 * (`status`, `body`), or the work left once the queue is let go (`later`:
 * its members' containers, and the answer). Sent and run outside the
 * queue (classStep), so nothing in the queue holds a reply.
 */
export type ClassStep = { status: number; body: unknown } | { later: () => Promise<unknown> };
/** A class edit affects active members belonging to the class owner. Deletion clears every reference. */
export function editableClassMembers(store: Pick<Store, 'listAgentsInClass'>, cls: AgentClass): Agent[] {
  return store.listAgentsInClass(cls.id).filter(a => a.ownerId === cls.ownerId && a.state !== 'ARCHIVED');
}
/**
 * What an agent runs, for a class change to tell whether the agent changed
 * it itself since (changedSince): its source, its image, and its model
 * with the generation of its writes (Store.modelGeneration).
 */
type Since = { gen: number; model?: string; aiProfileId: string; image?: string };
/**
 * A class as one agent will take it: what is written to it (its source,
 * model, image) when its class changes or it joins one.
 */
export type ClassTarget = { id: string; model?: string; aiProfileId?: string; image?: string };
/** Which class settings a check was made for, to tell whether it still fits when written. */
export const classKey = (c: ClassTarget, unpin: boolean): string => JSON.stringify([c.id, c.model ?? null, c.aiProfileId ?? null, c.image ?? null, unpin]);
/**
 * A class checked against one agent, before anything is written and before
 * its class's queue is taken (checkClassFor): every check that asks its
 * machine (an image pin, the runtime a model needs) is made here, so a
 * container slow to answer, or a runner asleep, holds up no other change
 * of the class. `since`: what it ran when it was read for the check (a
 * change of its own made after stands: changedSince); `pin`: its own
 * model then, where the check and the write read it; `for`: the class
 * settings checked (classKey). `on`, on a check whose machine's questions
 * were all answered: what those read besides the class settings
 * (checkedOn), so an edit's next try keeps its answers while that is the
 * same (checkEditMembers, HB-0642). A refusal's `status`: 409 for one that
 * asking again may not meet (its image moved during the check), else 400.
 */
export type ClassCheck = { since: Since; for: string; on?: string; error: string; status?: 409 } | {
  since: Since; for: string; on?: string; switching: boolean; target: AIProfile; imageChange: boolean; unpin: boolean;
  dropPin: boolean; modelWaitsForRebuild: boolean; pin?: string | null;
  /**
   * A class with only a source, over its budget's cheaper model that source
   * does not keep: its owner's own model (the switch's fromModel), which the
   * new source offers and its runtime there can run, put back in place of
   * the source's default, as a class keeps the pin of an agent no budget
   * switched (HB-1477 review). The next pass after the rebuild switches it
   * down again.
   */
  ownBack?: string;
  /**
   * A source switch's: the image its rebuild lands on, as its check read it
   * (finalModelCheck with `rebuildOn`), read again once the checks are done
   * (imageReadAgain) and kept on the agent with the write for that rebuild
   * (coordination/judgedImage.ts, HB-1772).
   */
  read?: RuntimeRead;
  /**
   * The class's model alone while a rebuild waits for the agent (its source
   * switch's, or its next start's: modelLandsOn): the image that rebuild
   * lands on, as its check read it, kept on the agent with the write for that
   * rebuild (keepModelJudgedImage, HB-1787).
   */
  modelRead?: RuntimeRead;
  destination?: string;
  imageCheck?: string;
};
/** A class's machine-login Max source for an agent on a runner: refused at its check and again at its write. */
const CLASS_RUNNER = "the class's machine-login Max source can't reach an agent on a runner — use a setup-token source";
/**
 * A class written to one agent, checked by checkClassFor (`check`, for
 * these settings): its record only, in one transaction, and nothing that
 * asks its machine. `agent`: as read in the class's queue. `from`: the
 * class it is in as the caller read it; `cls.id` for a member of an edit.
 * A change of its own made since its check stands: nothing is written
 * (`changed`); its own model set meanwhile where the check read it, also
 * nothing (`moved`: checked again, it may be written). `ledger`: its model
 * change goes in the ledger as the class's, read around this write alone
 * (it is handed the models as they were before the write).
 * `finish`, when its model is to go on its runtime now, does that
 * container work; the caller runs it once the class's queue is let go.
 */
export type ClassWrite = { rebuild: boolean; error?: string; status?: 409; changed?: boolean; moved?: boolean; finish?: () => Promise<{ rebuild: boolean; rebuildReason?: string; modelPending?: string }> };
/** A class change whose checks never fitted the class and its members as they were then, three tries running: nothing written. */
export const classChangedThrice: ClassStep = { status: 409, body: { error: 'The class or its members kept changing while this applied. Nothing was changed; try again.' } };
/**
 * A class edit as asked (PUT /v1/agent-classes/:id), read against the class
 * as it is now: its new settings. `row`: the class as read, which tells
 * whether it changed between the edit's checks and its turn in the queue;
 * `b`: the limits the request named.
 */
export type ClassEdit = { cls: AgentClass; row: string; name: string; model?: string; aiProfileId?: string; image?: string; memoryCap?: string; swapAllowance?: string; b: { memoryCap?: string | null; swapAllowance?: string | null } };
/** The model of each agent before a write, as the model-change ledger reads it (modelLedger.ts snapshotModels). */
export type ModelsBefore = Map<string, string | undefined>;

/** What class changes need from the process they run in. */
/** The limits a restart owed (limitsAfterRestart): what waits for them, by agent, and the end of them all. */
export interface LimitsOwed {
  /** An agent's limits on, when it was owed some (never rejects); else what `ready` gives for it. */
  before(agentId: string): Promise<void>;
  /** Every owed agent's limits on, or given up on. Never rejects. */
  readonly done: Promise<void>;
}

export interface ClassChangesDeps {
  factoryStartup?: FactoryStartup;
  shutdown?: AppShutdown;
  store: Store;
  /** A line to the log and to the agent's timeline. */
  trace: (agentId?: string) => (event: string, detail: Record<string, unknown>) => void;
  /** The setup or rebuild in flight for an agent (the setup and rebuild queue), or undefined. */
  inFlight: (agentId: string) => Promise<void> | undefined;
  /** Deleted or being deleted: nothing more is stored for it. */
  agentGone: (id: string) => boolean;
  models: Pick<ModelRuntime, 'applyModelToRuntime' | 'imagePinCheck' | 'finalModelCheck'>;
  limits: Pick<MemoryLimits, 'limitsTold' | 'limitsAfterDetach'>;
  /** The runtime provider of a host (this machine, or a runner): a switch's image read again (imageReadAgain). Throws on an unknown host. */
  providerFor: (hostId: string) => RuntimeProvider;
}

export interface ClassChanges {
  /**
   * The class tag off an agent whose source, model or image is no longer
   * what its class sets, and the limits that apply without the class put on
   * its container. Called in one transaction with the write that drifted it.
   */
  detachClassIfDrifted(agentId: string): Detach;
  /** `fn` in the queues of these classes (taken in one order): one change to a class at a time. */
  inClassQueue<T>(classIds: Array<string | null | undefined>, fn: () => Promise<T>): Promise<T>;
  /** An edit of this class is under way, from its first check: a detach waits for classEditEnded. */
  classEditBegun(classId: string): void;
  classEditEnded(classId: string): void;
  /** A class whose refused detach is still owed answers an edit before it checks any machines. */
  classEditRefusal(...classes: (AgentClass | undefined)[]): { status: number; body: { error: string } } | undefined;
  /** A class checked against one agent, before anything is written and before its class's queue is taken. */
  checkClassFor(agent: Agent, cls: ClassTarget, unpinAsked?: boolean): Promise<ClassCheck>;
  /**
   * A source switch's check with the image it read read again, last before
   * the class's queue is taken (nothing in it asks a machine): moved to
   * another image since, the check is a refusal, and nothing is written to
   * the agent (HB-1772). Any other check as it was.
   */
  imageReadAgain(agentId: string, check: ClassCheck): Promise<ClassCheck>;
  /** A class written to one agent, checked by checkClassFor: its record only, in one transaction. */
  applyClassToAgent(agent: Agent, cls: ClassTarget, check: ClassCheck, opts: { from: string | null; ledger?: (before: ModelsBefore) => void }): ClassWrite;
  /**
   * Each member of an edited class checked against its new settings, outside
   * the class's queue. `before`: the checks of the edit's try before, each
   * kept for a member it still fits without asking its machine again.
   */
  checkEditMembers(e: ClassEdit, before?: Map<string, ClassCheck>): Promise<Map<string, ClassCheck>>;
  /** An edit's records, in its class's queue: the class row, then each member with its check. */
  writeClassEdit(e: ClassEdit, checks: Map<string, ClassCheck>, last: boolean, ledger: (before: ModelsBefore) => void): ClassStep | { again: true };
  /** It runs what a class last wrote to it: a change found since a check was its class's, not its owner's. */
  asItsClassWroteIt(agentId: string): boolean;
  /** A new class, as its route checked it (HB-1621): stored, and read back as stored. */
  createClass(c: { id: string; ownerId: string; name: string; model?: string; aiProfileId?: string; image?: string; memoryCap?: string; swapAllowance?: string }): AgentClass | undefined;
  /** A class deleted, in its queue: the class tag comes off its members with it, their models left as they are (HB-1621). */
  deleteClass(classId: string): void;
  /** An agent out of its class, only while it is still in `from`, the class the caller read: false, and nothing written, when another change moved it first (HB-1621). */
  leaveClass(agentId: string, from: string | null): boolean;
  /** The class's model this agent waits to run until the image that can run it is on (publicAgent's rebuildWaits). */
  modelWaitingForImage(agentId: string): string | undefined;
  /** An agent deleted, or one whose making failed: what was kept for it here goes. */
  forgetAgent(agentId: string): void;
  stop(): void;
  /**
   * After a restart: the limits of each agent taken out of its class as this
   * service was built (a detach an earlier process had left to be decided),
   * put on its container once `ready` says the agent is (its own operations
   * the start settles are settled, HB-0839). Each agent's on its own:
   * `before` an agent's model and its budget are told, its limits are on;
   * an agent owed none waits only for `ready`. One at a time among those
   * that are ready, as before (each is a docker update of a container).
   * Never rejects.
   */
  limitsAfterRestart(ready?: (agentId: string) => Promise<void>): LimitsOwed;
}

export const classStartup = factoryPhases<{ decidePendingDetaches(): void }>([
  { name: 'class-settings', needs: [], run() {} },
  { name: 'class-detaches-decided', needs: ['class-settings'], run(service) { service.decidePendingDetaches(); } },
]);

export function createClassChanges(deps: ClassChangesDeps): ClassChanges {
  const service = createClassChangeService(deps);
  classStartup.bind(deps.factoryStartup, service);
  return service.api;
}

function createClassChangeService(deps: ClassChangesDeps): { api: ClassChanges; decidePendingDetaches(): void } {
  const { store, trace, inFlight, agentGone, providerFor } = deps;
  const { applyModelToRuntime, imagePinCheck, finalModelCheck } = deps.models;
  const { limitsTold, limitsAfterDetach } = deps.limits;
  /**
   * A class's model written to an agent whose runtime is too old for it,
   * with the image that brings one new enough (applyClassToAgent's
   * modelWaitsForRebuild): that model is kept for the agent in the store
   * (`agent_holds`, 'model-waits-image'), in the transaction that writes
   * it, so the list says it waits for its rebuild after a restart too
   * (HB-0809). The next class written to it replaces or removes it, and so
   * does the rebuild that makes its new container (provisioning/runtimeSpec.ts, recordApplied).
   */
  const modelWaitingForImage = (agentId: string): string | undefined => store.agentHold(agentId, 'model-waits-image');
  /**
   * Edits of each class under way, from their first check to the end of
   * their turn in its queue (PUT /v1/agent-classes/:id), and who waits for
   * them to be done (classEditsDone): a detach decided after them.
   */
  const classEditsUnderWay = new Map<string, { n: number; idle: Array<() => void> }>();
  // A live edit owns its hold until its decision fails. Startup recovers interrupted edits.
  const refusedDetaches = new Map<string, string>(); // agent id -> class id
  function stillOwed(agentId: string, classId: string): Agent | undefined {
    if (store.agentHold(agentId, 'class-detach') === classId) {
      const agent = store.getAgent(agentId);
      if (agent && agent.state !== 'DELETED') return agent;
    }
    refusedDetaches.delete(agentId);
    return undefined;
  }
  function classEditRefusal(...classes: (AgentClass | undefined)[]) {
    for (const [agentId, owedClass] of refusedDetaches) {
      const cls = classes.find(c => c?.id === owedClass);
      if (!cls) continue;
      const member = stillOwed(agentId, cls.id);
      if (member?.classId === cls.id && member.ownerId === cls.ownerId) {
        return { status: 409, body: { error: DETACH_BUSY } };
      }
    }
  }
  /**
   * The detach decisions each agent still waits for, per class it may leave
   * (detachClassIfDrifted's 'pending'; keyed by agent and class). Its mark
   * in the store ('class-detach', which names that class) goes with the
   * last of them.
   */
  const detachWaits = underWay();
  const detachKey = (agentId: string, classId: string): string => `${agentId}\n${classId}`;
  const classEditBegun = (classId: string): void => {
    const e = classEditsUnderWay.get(classId) ?? { n: 0, idle: [] };
    e.n++;
    classEditsUnderWay.set(classId, e);
  };
  const classEditEnded = (classId: string): void => {
    const e = classEditsUnderWay.get(classId);
    if (!e || --e.n > 0) return;
    classEditsUnderWay.delete(classId);
    for (const go of e.idle) go();
  };
  const classEditsDone = (classId: string): Promise<void> => {
    const e = classEditsUnderWay.get(classId);
    return e ? new Promise<void>((go) => { e.idle.push(go); }) : Promise.resolve();
  };
  /**
   * Q4 of the 2026-09-11 review: a class is a "set" action plus a tag, and a
   * later class edit re-applies to every tagged agent. So when an agent's
   * source or model is changed by hand (card or bulk) to something the class
   * doesn't pin, drop the tag — otherwise the next class edit would silently
   * yank the agent back. `detached`: it did.
   * When the class it leaves set a memory cap or a swap allowance, the
   * limits that apply now go on its container (its own or the
   * fleet's: applyCurrentLimits reads it without its class, whatever the
   * class row says by then), as removing the class by hand does (HB-0561),
   * and a running agent whose limits went on hears its new budget
   * (limitsTold, HB-0599). Here, so every path that detaches does both: the
   * model route, PATCH, the bulk switch and the default-model sweep; the
   * callers only say what happened.
   * Called in one transaction with the model, source or image write that
   * drifted it; the tag comes off only while it is still the class read
   * (setAgentClassIf). The limits start once that has committed and the
   * caller's own steps after it have run: a rebuild under way then (one the
   * caller kicked, or any other), they go on after it, off the request, as
   * it may have read the class's. `limits`: those put on now, to say a
   * refusal (memoryPending, traced). Never rejects.
   * An edit of its class under way (checking its members or writing
   * them, classEditsUnderWay), which may make it look drifted only because
   * it has not reached it yet: decided once the edits under way are done,
   * on the agent as they left it, in the class's queue and off the request
   * (`detached: 'pending'`; a failure traced); its limits then go on
   * outside the queue. Another agent joining or leaving the class does not
   * make it wait. Nothing that runs in a class's queue calls this (the
   * edit, its deletion and a join use driftedFrom), so it never waits on
   * itself.
   * A decision left for later is kept in the store as well ('class-detach',
   * the class it may leave), written here, so in the caller's transaction
   * with the write that drifted it. The process ending before it is decided
   * ends the edit too, whose own write would have taken the agent out: the
   * next process decides it as it builds this service (the loop at the foot
   * of createClassChanges), on the agent and the class as they were left. Without that the agent
   * stayed in its class, and the class's next edit wrote the class's model
   * over its owner's choice (HB-0820).
   */
  // A class with no limits of its own left nothing on its container: not touched (a runner asleep holds up no answer).
  const setsLimits = (cl: AgentClass | undefined): boolean => !!(cl?.memoryCap || cl?.swapAllowance);
  /**
   * A detach left for after its class's edit, decided: the tag comes off
   * when it is still in that class and still not what the class asks for.
   * One transaction with its stored mark, which goes when `last` (no other
   * decision waits for this agent). True: the class set limits, and those
   * that apply without it are to go on its container (limitsAfterDetach).
   */
  const decideDetach = (agentId: string, classId: string, when: 'restart' | 'edit' | 'retry', last: boolean): boolean => store.transact(() => {
    // The agent may have been deleted or its hold cleared since a failed attempt.
    if (when !== 'edit' && store.agentHold(agentId, 'class-detach') !== classId) return false;
    if (last) store.clearAgentHold(agentId, 'class-detach', classId);
    const cl = store.getAgentClass(classId);
    if (!detachDriftedMember(store, agentId, classId, cl)) return false;
    const after = when === 'restart' ? 'when Hatchabot started again: a restart had cut its class change off'
      : when === 'retry' ? 'when Hatchabot retried the pending detach' : 'once the class change under way was done';
    trace(agentId)('class.detached', { after });
    return setsLimits(cl);
  });
  const detachClassIfDrifted = (agentId: string): Detach => {
    const a = store.getAgent(agentId);
    if (!a?.classId) return { detached: false };
    const classId = a.classId;
    const c = store.getAgentClass(classId);
    if (c && !driftedFrom(store, a, c)) return { detached: false };
    if (c && classEditsUnderWay.has(classId)) {
      store.setAgentHold(agentId, 'class-detach', classId);
      store.afterCommit(() => {
        const waits = detachKey(agentId, classId);
        const waiting = detachWaits.enter(waits);
        // Account cleanup can settle the hold while this edit still waits on a machine.
        startRetryTimer();
        void classEditsDone(classId).then(() => inClassQueue([classId], async () => {
          waiting();
          // Still in that class, and still not what it asks for, once its change is written.
          const last = !detachWaits.has(waits);
          try { return decideDetach(agentId, classId, 'edit', last); }
          catch (err) {
            if (last) enrollRetry(agentId, classId);
            throw err;
          }
        })).then((limits) => limits ? limitsAfterDetach(agentId) : undefined)
          .catch((err) => trace(agentId)('class.detach_failed', { why: String((err as Error)?.message ?? err).slice(0, 200) }));
      });
      return { detached: 'pending' };
    }
    if (!store.setAgentClassIf(agentId, classId, null)) return { detached: false };
    if (!setsLimits(c)) return { detached: true };
    const committed = new Promise<void>(resolve => store.afterCommit(resolve));
    return { detached: true, limits: committed.then(() => limitsAfterDetach(agentId)) };
  };
  /**
   * One change to a class at a time: an edit, its deletion, an agent joining
   * or leaving it. Each reads the class as the one before left it and
   * writes all of it (the class's row, its members' records). Two edits
   * close together applying at once left members on the earlier one's
   * model, and one joining meanwhile missed the edit (HB-0560). Only the
   * records are written in the queue: the containers (a model, memory
   * limits) are changed after it, in each agent's own turn
   * (applyModelToRuntime, applyCurrentLimits), which reads the agent as
   * it is then, so a slow or sleeping container holds up no other change
   * of the class and the last change stored is the one that lands
   * (classStep). Several classes (an agent moving from one to another) are
   * queued for in one order, so two moves the other way round never wait on
   * each other.
   */
  const classQueues = keyedLock({ name: 'classQueues' });
  const inClassQueue = <T>(classIds: Array<string | null | undefined>, fn: () => Promise<T>): Promise<T> => {
    const ids = [...new Set(classIds.filter((c): c is string => !!c))].sort();
    return ids.reduceRight<() => Promise<T>>((inner, id) => () => classQueues.run(id, inner), fn)();
  };
  const runsModel = (a: Agent): string | undefined => { const p = store.getAIProfile(a.aiProfileId); return p ? effectiveModel(a, p) : a.model; };
  const sinceOf = (a: Agent): Since => ({ gen: store.modelGeneration(a.id), model: runsModel(a), aiProfileId: a.aiProfileId, image: a.image });
  /**
   * Its source or image changed, or a model was written for it that changed
   * what it runs. A write that keeps what it runs (the same model chosen
   * again) is no change of its own; nor is a new source default it follows,
   * written to no agent, nor a write Hatchabot made on its own (the
   * budget's switch down and restore, the default-model sweep's hold),
   * which leaves the model generation as it was.
   */
  const changedSince = (agentId: string, since: Since): boolean => {
    const now = store.getAgent(agentId);
    if (!now || now.aiProfileId !== since.aiProfileId || (now.image ?? null) !== (since.image ?? null)) return true;
    return store.modelGeneration(agentId) !== since.gen && runsModel(now) !== since.model;
  };
  /**
   * Why a class may not be written to this agent now, or nothing: a source
   * switch not under a rebuild or a move, which reads the source as it goes
   * (HB-0063), and a source or image change not under an operation on disk
   * (held, interrupted), as PATCH and the bulk switch refuse: it resumes on
   * the settings it began with (HB-0573). Asked by checkClassFor before its
   * runtime checks, and by applyClassToAgent just before the write.
   */
  const classWriteRefusal = (agent: Agent, switching: boolean, imageChange: boolean): string | undefined => {
    if (switching || imageChange) {
      const block = agentWorkRefusal(agent.id, { store, requesterId: agent.ownerId, operationOnly: true, ownerRequired: true });
      if (block) return block.message;
    }
    if (switching && agentWorkRefusal(agent.id)) return 'busy (a rebuild, a move or a backup) — apply the class again when that is done';
    return undefined;
  };
  /**
   * What a check's questions to the agent's machine (an image pin, the
   * runtime a model needs) read besides the class settings: what it runs
   * (`since`), its own model, its owner, the machine it is on and its
   * container there, its state and the time its record last changed (a
   * rebuild, a start, a stop or a move writes it), and the source it was
   * checked against, as stored. The same in a later check of the same
   * settings, with nothing under way on it then, the machine is asked the
   * same questions of the same container: its answers stand (HB-0642).
   * Not in it: the image a tag names on the machine. For a source switch
   * that image is read again once the checks are done, a kept one's too
   * (imageReadAgain), and the rebuild judges it again (HB-1772). For an image
   * pin alone, a tag rebuilt between two tries is not seen, as one rebuilt
   * between the write and the rebuild that puts the pin on is not either
   * (nothing checks it then); a kept answer widens that window by the
   * seconds of one try.
   */
  const checkedOn = (a: Agent, since: Since, target: AIProfile): string => JSON.stringify([
    !!modelLandsOn(a), since, a.model ?? null, a.ownerId, !!a.ops, a.hostId, store.getHost(a.hostId)?.kind ?? null, a.runtimeRef ?? null, a.state, a.updatedAt, target,
  ]);
  /**
   * `before`: an earlier check of this agent (an edit's try before): kept,
   * without asking its machine again, while it is for these settings and
   * what its machine's questions read is the same (checkedOn). The checks
   * that read only the store are made again whatever it says.
   */
  const checkClassFor = async (agent: Agent, cls: ClassTarget, unpinAsked = false, before?: ClassCheck): Promise<ClassCheck> => {
    const since = sinceOf(agent), key = classKey(cls, unpinAsked);
    // Validate the WHOLE class against the agent's TARGET source before writing
    // anything — a failed model check must not leave the agent half-switched.
    const switching = !!cls.aiProfileId && cls.aiProfileId !== agent.aiProfileId;
    const target = store.getAIProfile(switching ? cls.aiProfileId! : agent.aiProfileId);
    if (!target) return { since, for: key, error: switching ? 'class source unavailable' : 'agent has no AI source' };
    if ((switching || cls.model) && !store.getHost(agent.hostId)) return { since, for: key, status: 409, error: MACHINE_GONE };
    if (switching && agent.ops && target.vendor === 'local') return { since, for: key, error: "the Hatchabot agent can't use a local model" };
    // Not under a rebuild, a move or an operation on disk (classWriteRefusal);
    // asked again just before the write, after the runtime checks below.
    const refused = classWriteRefusal(agent, switching, false);
    if (refused) return { since, for: key, error: refused };
    if (switching) {
      if (target.ownerId !== agent.ownerId && !target.shared) return { since, for: key, error: 'class source unavailable' };
      // Same layered guard as create/switch: a machine-login Max source is never
      // usable by another account's agent, shared flag or not.
      if (target.kind === 'subscription' && !target.secretRef && target.ownerId !== agent.ownerId) {
        return { since, for: key, error: "a machine-login Max source can't run another account's agent" };
      }
      // A runner cannot use this machine's login, as PATCH and the source switch refuse.
      if (machineLoginOnly(target) && store.getHost(agent.hostId)?.kind !== 'local') return { since, for: key, error: CLASS_RUNNER };
    }
    if (cls.model) {
      const prob = modelOverrideProblem(target, cls.model);
      if (prob) return { since, for: key, error: prob }; // e.g. local source, or model not on this source
    }
    // What follows was asked of its machine by the check before, for these
    // settings and the agent as it is now, and nothing is under way on it
    // (a rebuild, a move, a backup): those answers stand.
    const on = checkedOn(agent, since, target);
    const destination = modelDestinationKey(agent, target, cls.model);
    if (before?.on === on && before.for === key && !inFlight(agent.id) && !agentWorkRefusal(agent.id)) return before;
    // Kept for the next try only when every machine asked below answered:
    // a container or an image that gave no OpenClaw version passes these
    // checks, and is asked again.
    let answered = true;
    const heard = <T extends { unanswered?: true }>(r: T): T => { if (r.unanswered) answered = false; return r; };
    const kept = (): { on?: string } => (answered ? { on } : {});
    // The class image pins the agent (applied on its next rebuild); no class
    // image leaves whatever pin the agent has, unless the class edit cleared
    // the image that pinned it (unpin: back to the fleet default). Checked
    // like any pin before anything is written: a class image the agent's data
    // cannot go back to is refused for it, as PATCH image refuses it (#147),
    // and a refusal leaves its pin where it was (#149).
    const unpin = unpinAsked && !!agent.image;
    const imageChange = unpin || (!!cls.image && cls.image !== (agent.image ?? undefined));
    if (imageChange) {
      const pin = heard(await imagePinCheck(agent, unpin ? null : cls.image!));
      if (pin.problem) return { since, for: key, ...kept(), error: pin.problem };
    }
    // The class's model on a subscription, against the OpenClaw it will run
    // on: the image a source or image change rebuilds it on, and the
    // container it is applied to now. The model route refused it; a class
    // gave it (audit #069). Too old now but not after the class's new image:
    // it waits for that rebuild rather than break the agent until then.
    // Without a model of its own, the class still decides what the agent runs
    // when it changes its source or image: the agent's pin (dropped on a source
    // that cannot use it), else the source's default, checked the same way
    // (finalModelCheck; a class with only a source skipped it, HB-0556).
    let modelWaitsForRebuild = false;
    let dropPin = false;
    let ownBack: string | undefined;
    // What the first check of the image its rebuild lands on read (HB-1772).
    let read: RuntimeRead | undefined;
    // The class's model alone, while a rebuild waits: what its check read of the image that rebuild lands on (HB-1787).
    let modelRead: RuntimeRead | undefined;
    const rebuildOn = unpin ? null : (cls.image ?? agent.image ?? null);
    if (cls.model) {
      if (switching || imageChange) {
        const onImage = heard(await finalModelCheck(agent, target, { pin: cls.model, rebuildOn }));
        read = onImage.read;
        const tooOld = onImage.problem;
        if (tooOld) return { since, for: key, ...kept(), ...(!switching && modelLandsOn(agent) && { status: 409 as const }), error: tooOld };
      }
      if (!switching) {
        // A rebuild it waits for brings the model (its source switch's, or its
        // next start's): judged on the image that rebuild lands on, not the
        // container it runs now (HB-1787). With an image of the class's, that
        // image was judged above, and the container decides only whether the
        // model waits for it.
        const waits = imageChange ? undefined : modelLandsOn(agent);
        const now = heard(await finalModelCheck(agent, target, { pin: cls.model, ...waits }));
        const tooOld = now.problem;
        if (tooOld && !imageChange) return { since, for: key, ...kept(), ...(waits && { status: 409 as const }), error: tooOld };
        modelWaitsForRebuild = !!tooOld;
        modelRead = now.read;
      }
    } else if (switching || imageChange) {
      const runtime = heard(await finalModelCheck(agent, target, { switching, rebuildOn }));
      read = runtime.read;
      if (runtime.problem) return { since, for: key, ...kept(), error: runtime.problem };
      dropPin = !!runtime.dropPin;
      // On the cheaper model its budget switched it to, which the new source
      // drops: its owner's own model comes back if the new source offers it
      // and runs it there, not the source's default (HB-1477 review).
      const cheap = switching && agent.model ? store.openCheaperPause(agent.id) : undefined;
      const own = cheap && cheap.toModel === agent.model ? cheap.fromModel : undefined;
      if (own && own !== agent.model && (dropPin || modelOverrideProblem(target, agent.model!)) && !modelOverrideProblem(target, own)) {
        const restored = heard(await finalModelCheck(agent, target, { pin: own, rebuildOn }));
        if (!restored.problem) {
          if (read?.kind === 'image' && restored.read?.kind === 'image' && read.imageId !== restored.read.imageId) {
            return { since, for: key, status: 409, error: IMAGE_MOVED_DURING_CHECK };
          }
          ownBack = own;
          read = restored.read ?? read;
        }
      }
    }
    return {
      since, for: key, ...kept(), ...(cls.model || switching || imageChange ? { destination } : {}),
      ...(!answered && (read ?? modelRead)?.kind === 'image' ? { imageCheck: IMAGE_UNANSWERED } : {}), switching, target, imageChange, unpin, dropPin, modelWaitsForRebuild, ...(ownBack ? { ownBack } : {}),
      ...(read ? { read } : {}),
      ...(modelRead ? { modelRead } : {}),
      // Its own model, which the checks above and the write read (a class without one).
      ...(!cls.model && (switching || imageChange) ? { pin: agent.model ?? null } : {}),
    };
  };
  /**
   * A source switch's image read again on the machine the agent is on now
   * (imageMovedOn): the tag names another image than its check read, so that
   * check is not about the image its rebuild would land on, and it is a
   * refusal for this agent, nothing written, as the AI sources switch skips
   * it. Only a check that read an image ID asks its machine again. A refusal keeps no `on`: an edit's next
   * try asks again.
   */
  const imageReadAgain: ClassChanges['imageReadAgain'] = async (agentId, check) => {
    if ('error' in check) return check;
    if (!(await imageMovedOn(providerFor, store.getAgent(agentId)?.hostId, check.read ?? check.modelRead))) return check;
    // A conflict, as PATCH's own (agentEdits.ts SWITCH_IMAGE_MOVED): asked again, it may pass.
    return { since: check.since, for: check.for, error: IMAGE_MOVED_DURING_CHECK, status: 409 };
  };
  /**
   * What each agent ran once a class was last written to it
   * (applyClassToAgent): a join that finds the agent changed since its
   * check tells a change of its class (an edit of the class it leaves,
   * written just before in that class's queue) from one of its owner's.
   * An agent's entry goes when it is deleted.
   */
  const classWrote = new Map<string, Since>();
  const applyClassToAgent: ClassChanges['applyClassToAgent'] = (agent, cls, check, opts) => {
    if ('error' in check) return { rebuild: false, error: check.error, ...(check.status ? { status: check.status } : {}) };
    const { switching, imageChange, unpin, dropPin, modelWaitsForRebuild, ownBack } = check;
    // The source as it is now, for the checks that read only the store.
    const target = store.getAIProfile(check.target.id) ?? check.target;
    if (cls.model) {
      const prob = modelOverrideProblem(target, cls.model);
      if (prob) return { rebuild: false, error: prob };
    }
    const refused = classWriteRefusal(agent, switching, imageChange);
    if (refused) return { rebuild: false, error: refused };
    // Its class, then everything else, in one transaction: written only
    // while it is still in the class the caller read (setAgentClassIf), and
    // its own model, source and image are as its check read them
    // (`since`). A change of its own made meanwhile, outside the class's
    // queue, stands: nothing is written (`changed`), and whether it leaves
    // the class is decided once this change is done (detachClassIfDrifted).
    const before = snapshotModels(store, [agent.id]);
    // Judged again here, as PATCH does: deleted, or moved to a runner for a
    // switch to this machine's login, during the checks, nothing is written;
    // its source deleted past its hold (withSourceHold), nothing either.
    const wrote = store.transact(() => {
      if (agentGone(agent.id)) return 'no-agent' as const;
      if (changedSince(agent.id, check.since)) return 'changed' as const;
      const current = store.getAgent(agent.id)!;
      if (check.destination && !store.getHost(current.hostId)) return 'host-gone' as const;
      const pin = current.model ?? null;
      if (check.pin !== undefined && pin !== check.pin) return 'moved' as const;
      if (switching) {
        if (machineLoginOnly(target) && store.getHost(store.getAgent(agent.id)!.hostId)?.kind !== 'local') return 'runner' as const;
        // What the store would refuse at the write (setAgentAIProfile), asked before anything is written.
        const src = store.getAIProfile(cls.aiProfileId!);
        if (!src) return 'no-source' as const;
        // Another account's source its owner stopped sharing during the
        // checks above: the agent was put on a source its build then refused (HB-0970).
        const ownerId = store.getAgent(agent.id)!.ownerId;
        if (src.ownerId !== ownerId && (!src.shared || (src.kind === 'subscription' && !src.secretRef))) return 'unshared' as const;
      }
      if (containerRemade(store, agent.id, check.modelRead)) return 'destination' as const;
      if (check.destination && modelDestinationKey(current, target, cls.model) !== check.destination) return 'destination' as const;
      if (!store.setAgentClassIf(agent.id, opts.from, cls.id)) return 'changed' as const;
      if (switching) {
        store.setAgentAIProfile(agent.id, cls.aiProfileId!);
        // The image its check judged, kept for the rebuild its owner asks for
        // next (the class says it needs one), after a restart too (HB-1772).
        keepJudgedImage(store, agent.id, check.read);
        if (pin && !cls.model && (dropPin || modelOverrideProblem(target, pin))) {
          // Its owner's own model, checked above, while the switch it came from is still the one open (HB-1477 review).
          const cheap = ownBack ? store.openCheaperPause(agent.id) : undefined;
          store.setAgentModel(agent.id, cheap?.toModel === pin && cheap.fromModel === ownBack && !modelOverrideProblem(target, ownBack!) ? ownBack! : null);
        }
      }
      // On the cheaper model its budget switched it to (its source kept):
      // the class's model is the one that comes back when that ends.
      // `apply`: its runtime is told once the class's queue is let go
      // (`finish`, below), and the ask for that is stored with the model: a
      // restart between the two leaves it for the next process to tell
      // (modelRuntime.ts applyOwed), not for some later rebuild (HB-0809).
      if (cls.model && !(!switching && pin && pin !== cls.model && store.setCheaperPauseFrom(agent.id, pin, cls.model))) store.setAgentModel(agent.id, cls.model, { apply: !switching && !modelWaitsForRebuild });
      // The class's model is the cheaper one its budget switched it to: it is
      // what comes back when that switch ends, not the model the switch came
      // from, which would take it off its class's model (HB-1477 review).
      if (cls.model && pin === cls.model) store.setCheaperPauseFrom(agent.id, pin, cls.model);
      // The class's model judged on the image the rebuild it waits for lands on: kept for that rebuild (HB-1787).
      if (!switching && cls.model && cls.model === store.getAgent(agent.id)?.model) keepModelJudgedImage(store, agent.id, check.read ?? check.modelRead);
      if (imageChange) store.setAgentImage(agent.id, unpin ? null : cls.image!);
      // Its model waits for the image that can run it: kept with the write, or let go with it.
      if (cls.model && modelWaitsForRebuild) store.setAgentHold(agent.id, 'model-waits-image', cls.model); else store.clearAgentHold(agent.id, 'model-waits-image');
      // Moved to another source off the cheaper model its budget switched it
      // to: that switch ends as its class's doing. Left open, the next pass
      // took the new model for its owner's and left it there until the 1st,
      // over its budget. Closed so, the next pass judges it again on the new
      // source, once its rebuild is done, and what this wrote is what comes
      // back at the 1st (HB-1477).
      const cheap = switching && pin ? store.openCheaperPause(agent.id) : undefined;
      if (cheap?.toModel === pin && (store.getAgent(agent.id)!.model ?? null) !== pin) store.resumeBudgetPause(agent.id, cheap.month, new Date().toISOString(), CLASS_SOURCE);
      // Judged on the source its class moved it to before, with nothing
      // cheaper there: moved again, it is judged again on this one, and its
      // Usage says it waits for that, not that it is on the cheapest (HB-1477 review).
      if (switching) store.retagBudgetPause(agent.id, monthKey(Date.now(), machineTz()), CLASS_SOURCE_CHEAPEST, CLASS_SOURCE);
      return 'wrote' as const;
    });
    if (wrote === 'host-gone' || wrote === 'destination') return { rebuild: false, status: 409, error: wrote === 'host-gone' ? MACHINE_GONE : MODEL_DESTINATION_CHANGED };
    if (wrote === 'changed') return { rebuild: false, changed: true };
    if (wrote === 'moved') return { rebuild: false, moved: true };
    if (wrote !== 'wrote') return { rebuild: false, error: wrote === 'runner' ? CLASS_RUNNER : wrote === 'no-agent' ? 'it was deleted' : wrote === 'unshared' ? 'class source unavailable' : "the class's source was deleted meanwhile" };
    // A class edit commits all members together. Its model generation advances at that commit.
    store.afterCommit(() => { classWrote.set(agent.id, sinceOf(store.getAgent(agent.id) ?? agent)); });
    opts.ledger?.(before);
    // A source change is applied by a rebuild (auth/env are provision-time);
    // a model-only change applies now (live, or staged on the stopped volume).
    // A runtime that refused it still answers on its old model: said, not
    // counted as applied (audit #068). A source switch already waiting for a
    // rebuild takes the model with it.
    const rebuild = switching || imageChange;
    if (!switching && cls.model && !modelWaitsForRebuild) return { rebuild, finish: () => classModelOn(agent, target, cls.model!, rebuild) };
    return { rebuild };
  };
  /**
   * A class's model put on a member's runtime, once its record is written
   * (applyClassToAgent's `finish`): after its class's queue is let go, in
   * the agent's own turn (applyModelToRuntime), which reads what it runs
   * when it comes, so a later edit's model is the one that lands.
   */
  const classModelOn = async (agent: Agent, target: AIProfile, model: string, rebuild: boolean): Promise<{ rebuild: boolean; rebuildReason?: string; modelPending?: string }> => {
    const how = await applyModelToRuntime(agent.id).catch(() => 'failed' as const);
    const rebuildReason = modelRebuildReason(how);
    if (rebuildReason) return { rebuild: true, rebuildReason };
    if (how === 'gone') return { rebuild, modelPending: `its stored files are not on its machine: its volume is gone, so ${model} could not be written to it (a Rebuild would make a fresh, empty volume)` };
    if (how === 'failed' && !rebuild) {
      return { rebuild, modelPending: `its runtime did not take ${model}, so it still answers on its old model — try again, or Rebuild it to apply` };
    }
    // A rebuild under way: it puts the model on from the record, or, past
    // that step already, the apply chained after it does. Applied there.
    // Neither took it (the rebuild failed, the runtime refused): traced on
    // the agent, which then shows the model still to come (pendingModel)
    // in the list and in its class's row.
    if (how === 'none' && !rebuild && !!inFlight(agent.id)) {
      const id = agent.id;
      const on = () => { const a = store.getAgent(id), p = a && store.getAIProfile(a.aiProfileId); return !a || !p || a.appliedModel === effectiveModel(a, p); };
      void inFlight(id)!.then(async () => {
        if (on()) return;
        const after = await applyModelToRuntime(id).catch(() => 'failed' as const);
        if (after !== 'live' && after !== 'staged' && !on()) trace(id)('model.apply_failed', { model, why: `the rebuild it waited for did not put it on, nor did a try after it (${after})` });
      }).catch(() => undefined);
      return { rebuild };
    }
    // Busy (a snapshot, a backup, a move): stored only. Not applied, so not
    // counted as applied, while its runtime runs another model (HB-0564).
    // With nothing applied on record, it runs what it ran before: its pin,
    // or its source's default (which may be the class's model already).
    const now = how === 'none' && !rebuild ? store.getAgent(agent.id) : undefined;
    if (now?.runtimeRef && !now.migratedTo && (now.state === 'RUNNING' || now.state === 'STOPPED')
      && (now.appliedModel ? now.appliedModel !== model : effectiveModel(agent, target) !== model)) {
      return { rebuild, modelPending: `it was busy with another operation, so ${model} is recorded but it still answers on its old model — apply the class again once that is done, or Rebuild it to apply` };
    }
    return { rebuild };
  };
  const unpinFor = (e: ClassEdit, a: Agent): boolean => !e.image && !!e.cls.image && a.image === e.cls.image;
  const editTarget = (e: ClassEdit): ClassTarget => ({ id: e.cls.id, model: e.model, aiProfileId: e.aiProfileId, image: e.image });
  /**
   * Each member of an edited class checked against its new settings, outside
   * the class's queue. Tried again (writeClassEdit's `again`: one joined, the
   * class changed), a member whose check of the try before still fits keeps
   * it, and its machine is not asked again: only one changed since, and one
   * new, are (checkClassFor's `before`). Each try asked every member's
   * machine again, so a slow or sleeping runner held each one (HB-0642).
   */
  const checkEditMembers = async (e: ClassEdit, before?: Map<string, ClassCheck>): Promise<Map<string, ClassCheck>> => {
    const members = editableClassMembers(store, e.cls);
    const checked = await sixAtATime(members, async (a) => [a.id, await checkClassFor(a, editTarget(e), unpinFor(e, a), before?.get(a.id))] as const);
    // Once every member is checked, last before the queue: a switch's image
    // read again, a kept check's too (a tag rebuilt between two tries, HB-1772).
    // Only a member whose source switches, on a check that read an image, has
    // its machine asked, once on each try (imageReadAgain).
    const again = await sixAtATime(checked, async ([id, c]) => [id, await imageReadAgain(id, c)] as const);
    return new Map(again);
  };
  /**
   * An edit's records, in its class's queue: the class row, then each member
   * with its check. A member with none that fits these settings (one that
   * joined since, the class changed since) asks for the checks again
   * (`again`); on the last try, nothing is written (classChangedThrice).
   * A member the budget switched to a cheaper model keeps it, and gets
   * the class's model back when that ends (applyClassToAgent).
   * The class's row and every member's record are one transaction
   * (HB-0809): each was its own, so a process killed between two left the
   * class saying one thing and some of its members running another, with
   * nothing to say an edit had been cut off. Now it is all of them or
   * none. What follows the records (each member's container: its model, its
   * limits) is asked for in the store or put right at the next start
   * (modelRuntime.ts applyOwed; the limits check; memoryLimits.ts tellRunning).
   */
  const writeClassEdit: ClassChanges['writeClassEdit'] = (e, checks, last, ledger) => {
    const { cls } = e;
    const refusal = classEditRefusal(cls);
    if (refusal) return refusal;
    const target = editTarget(e);
    const members = editableClassMembers(store, cls);
    const fits = (a: Agent) => checks.get(a.id)?.for === classKey(target, unpinFor(e, a));
    if (members.some((a) => !fits(a))) return last ? classChangedThrice : { again: true };
    return store.transact(() => writeEditRecords(e, checks, members, ledger));
  };
  const writeEditRecords = (e: ClassEdit, checks: Map<string, ClassCheck>, members: Agent[], ledger: (before: ModelsBefore) => void): ClassStep => {
    const { cls, name, model, aiProfileId, image, memoryCap, swapAllowance, b } = e;
    const target = editTarget(e);
    // The class row and its members are written with nothing awaited
    // between, so no other change of the class reads the new row before its
    // members have it.
    store.upsertAgentClass({ id: cls.id, ownerId: cls.ownerId, name, model, aiProfileId, image, memoryCap, swapAllowance });
    // Propagate the (possibly changed) model/source/image to every agent in the class.
    // modelPending: members whose runtime refused the class's model — the
    // record has it, the agent still answers on its old one (audit #068).
    type Done = { agentId: string; imageChecks: string[]; applied: number; needRebuild: number; skipped: string[]; modelPending: string[] };
    const nothing = (agentId: string): Done => ({ agentId, imageChecks: [], applied: 0, needRebuild: 0, skipped: [], modelPending: [] });
    // Each member's container work once the queue is let go, six at a time,
    // each in its agent's own turn; said in member order.
    const later: Array<() => Promise<Done>> = [];
    for (const m of members) {
      const a = store.getAgent(m.id);
      if (!a || a.classId !== cls.id) continue; // it left the class meanwhile
      // The class image cleared: members it had pinned go back to the fleet
      // default (needs a rebuild), and the rest of the edit (model, source)
      // still applies — it was skipped (night review). Unpinned only once
      // the whole change passed: a refused model kept the pin gone (#149).
      const r = applyClassToAgent(a, target, checks.get(a.id)!, { from: cls.id, ledger });
      // Its own model, source or image changed since its check: that
      // change stands, and nothing of the class is written to it. Still
      // what the class now asks for, it stays, and the class's limits reach
      // it as they do the rest. Otherwise it leaves the class here, said,
      // rather than stay in it on the class's old settings; the limits that
      // apply without it go on when the class set any.
      // (One taken out of the class meanwhile is not read as a member here:
      // nothing is awaited between this read and its write.)
      // Its own model set while it was checked (`moved`, for a class without a
      // model whose source or image moves): the same.
      if ((r.changed || r.moved) && driftedFrom(store, store.getAgent(a.id) ?? a, { model, aiProfileId, image })) {
        const left = store.setAgentClassIf(a.id, cls.id, null);
        if (left) trace(a.id)('class.detached', { after: 'as its class was edited, after its own change' });
        const limitsToo = left && !!(cls.memoryCap || cls.swapAllowance || memoryCap || swapAllowance);
        later.push(async () => {
          const kept = limitsToo ? await limitsAfterDetach(a.id) : {};
          const note = kept.memoryPending ? `; its container kept its old memory limits (${kept.why ?? 'not applied'})` : '';
          const what = r.moved ? 'its own model was set while this was checked, and it keeps it' : 'its own model, source or image was changed while this applied, and keeps that change';
          return { ...nothing(a.id), skipped: [`${a.name}: ${what}${left ? '; it left the class' : ''}${note}`] };
        });
        continue;
      }
      // A class cap reaches members without a cap of their own, live.
      // Its swap allowance too (swap.ts), which a class cap can also shrink.
      // Named in the request, they are applied even when the class already
      // says so: a retry after a container refused them saw no change, did
      // nothing and answered with no skips (#220). The limits that apply
      // to it as it is then (applyCurrentLimits): its class's as saved,
      // unless it left the class while the model was applied.
      const capMoved = memoryCap !== cls.memoryCap && !a.memoryCap;
      const swapMoved = swapAllowance !== cls.swapAllowance && !a.swapAllowance;
      const asked = (b.memoryCap !== undefined || b.swapAllowance !== undefined) && (!a.memoryCap || !a.swapAllowance);
      const limits = capMoved || swapMoved || asked || (memoryCap !== cls.memoryCap && !!effectiveSwapAllowance(a, { memoryCap, swapAllowance }));
      later.push(async () => {
        const done = nothing(a.id);
        if (r.changed) done.applied++;
        else if (r.error) done.skipped.push(`${a.name}: ${r.error}`);
        else if (r.moved) done.skipped.push(`${a.name}: its own model was set while this was checked — apply the class again`);
        else {
          const check = checks.get(a.id);
          if (check && 'imageCheck' in check && check.imageCheck) done.imageChecks.push(`${a.name}: ${check.imageCheck}`);
          const on = r.finish ? await r.finish() : { rebuild: r.rebuild, modelPending: undefined };
          if (on.modelPending) done.modelPending.push(`${a.name}: ${on.modelPending}`);
          else { done.applied++; if (on.rebuild) done.needRebuild++; }
        }
        if (!limits) return done;
        // Its new budget, told (HB-0599): unless the cap is its own.
        const out = await limitsTold(a.id, { when: "its class's limits changed", tellIf: () => !a.memoryCap && (capMoved || b.memoryCap !== undefined) });
        if (out.why) done.skipped.push(`${a.name}: ${out.why}`);
        else if (out.applied) {
          if (capMoved) trace(a.id)('memory.cap_set', { cap: 'class', effective: out.applied.memory, live: true });
          if (swapMoved) trace(a.id)('memory.swap_set', { swap: 'class', effective: out.applied.swap ?? 'off', live: true });
        }
        return done;
      });
    }
    return {
      later: async () => {
        const finished = await sixAtATime(later, (step) => step());
        const all = finished.filter(d => agentWorkState(store, d.agentId)?.ownerId === cls.ownerId);
        const current = store.getAgentClass(cls.id);
        if (current && current.ownerId !== cls.ownerId) return undefined;
        return {
          class: current,
          applied: all.reduce((n, d) => n + d.applied, 0),
          needRebuild: all.reduce((n, d) => n + d.needRebuild, 0),
          ...(all.some(d => d.imageChecks.length) && { imageChecks: all.flatMap(d => d.imageChecks) }),
          skipped: all.flatMap((d) => d.skipped),
          modelPending: all.flatMap((d) => d.modelPending),
        };
      },
    };
  };

  /**
   * Detaches an earlier process left to be decided (HB-0820): it ended with
   * an edit of the class under way, and the decision and the edit ended
   * with it. The startup phase decides them before admission. A refused
   * write keeps its class busy and is retried with the stored hold. On
   * the agent and the class as they were left: an edit that never wrote
   * leaves the class as it was, and one that wrote did so whole
   * (writeClassEdit). The limits of those that left a class which set any
   * go on their containers once the machines are asked (limitsAfterRestart).
   */
  const limitsOwed: Array<{ agentId: string; finished?: () => void }> = [];
  function recoverDetach(agentId: string, classId: string): boolean {
    try {
      if (refusedDetaches.has(agentId) && !stillOwed(agentId, classId)) return false;
      const limits = decideDetach(agentId, classId, refusedDetaches.has(agentId) ? 'retry' : 'restart', true);
      refusedDetaches.delete(agentId);
      return limits;
    } catch (err) {
      const first = !refusedDetaches.has(agentId);
      enrollRetry(agentId, classId);
      if (first) {
        trace(agentId)('class.detach_failed', { why: String((err as Error)?.message ?? err).slice(0, 200) });
      }
      return false;
    }
  }
  let retryTimer: NodeJS.Timeout | undefined;
  let applyAfterResume: ((agentId: string) => Promise<void>) | undefined;
  let stopped = false;
  function stopRetryTimer() {
    clearInterval(retryTimer);
    retryTimer = undefined;
  }
  function enrollRetry(agentId: string, classId: string) {
    refusedDetaches.set(agentId, classId);
    startRetryTimer();
  }
  function startRetryTimer() {
    if (!stopped && !retryTimer) retryTimer = setInterval(servicePass(deps.shutdown, retryDetaches, store.adoption), 10_000).unref();
  }
  function applyRecoveredLimits(agentId: string): Promise<void> {
    if (applyAfterResume) return applyAfterResume(agentId);
    // Resume owns the provider call. Keep this pass in the drain until that call settles.
    return new Promise<void>(finished => limitsOwed.push({ agentId, finished }));
  }
  const retryUnderWay = underWay();
  async function retryDetaches() {
    if (stopped) return;
    const release = retryUnderWay.tryEnter();
    if (!release) return;
    try {
      const agents = new Set(store.agentHolds('class-limits').map(hold => hold.agentId));
      for (const [agentId, classId] of refusedDetaches) {
        if (recoverDetach(agentId, classId)) agents.add(agentId);
      }
      await Promise.all(Array.from(agents, applyRecoveredLimits));
      if (stopped || refusedDetaches.size) return;
      if (detachWaits.total && store.agentHolds('class-detach').length) return;
      if (!store.agentHolds('class-limits').length) stopRetryTimer();
    } finally { release(); }
  }
  function decidePendingDetaches() {
    if (store.agentHolds('class-limits').length) startRetryTimer();
    for (const left of store.agentHolds('class-detach')) {
      if (recoverDetach(left.agentId, left.value)) limitsOwed.push({ agentId: left.agentId });
    }
  }
  const limitsAfterRestart = (ready: (agentId: string) => Promise<void> = async () => undefined): LimitsOwed => {
    const one = semaphore(1, 'limitsAfterRestart');
    const applyLimits = (agentId: string) => ready(agentId).catch(() => undefined).then(async () => {
      let finished: Promise<void> | undefined;
      while (!stopped) {
        await one.acquire();
        let rebuilding: Promise<void> | undefined;
        try {
          if (stopped) return;
          rebuilding = inFlight(agentId);
          if (!rebuilding || rebuilding === finished) {
            const owed = store.agentHold(agentId, 'class-limits');
            await limitsTold(agentId);
            if (!stopped && owed) store.clearAgentHold(agentId, 'class-limits', owed);
            return;
          }
        } finally { one.release(); }
        // Keep the pass open through this rebuild, leaving the slot for other ready agents.
        await rebuilding.catch(() => undefined);
        finished = rebuilding;
      }
    }).then(() => undefined, () => undefined);
    applyAfterResume = applyLimits;
    const on = new Map<string, Promise<void>>(limitsOwed.splice(0).map(({ agentId, finished }) =>
      [agentId, applyLimits(agentId).finally(finished)]));
    return {
      before: (agentId) => on.get(agentId) ?? ready(agentId),
      done: Promise.all(on.values()).then(() => undefined),
    };
  };

  const api: ClassChanges = {
    detachClassIfDrifted, inClassQueue, classEditBegun, classEditEnded, classEditRefusal,
    stop: () => {
      stopped = true;
      stopRetryTimer();
      for (const owed of limitsOwed.splice(0)) owed.finished?.();
    },
    checkClassFor, imageReadAgain, applyClassToAgent, checkEditMembers, writeClassEdit,
    asItsClassWroteIt: (agentId) => { const byClass = classWrote.get(agentId); return !!byClass && !changedSince(agentId, byClass); },
    createClass: (c) => { store.upsertAgentClass(c); return store.getAgentClass(c.id); },
    deleteClass: (classId) => store.deleteAgentClass(classId), // also clears class_id on its agents
    leaveClass: (agentId, from) => store.setAgentClassIf(agentId, from, null),
    modelWaitingForImage,
    forgetAgent: (agentId) => {
      classWrote.delete(agentId);
      store.clearAgentHold(agentId, 'model-waits-image'); store.clearAgentHold(agentId, 'class-detach');
    },
    limitsAfterRestart,
  };
  return { api, decidePendingDetaches };
}

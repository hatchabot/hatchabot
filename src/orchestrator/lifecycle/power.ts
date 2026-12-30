import { agentWorkRefusal } from '../coordination/agentWork.js';
import { trackedWork } from '../../util/appShutdown.js';
import { recordOwnerStart, type OwnerStartIntent } from '../usage/budgets.js';
import type { Agent } from '../../domain/types.js';
import { rebuildPolicy } from '../../domain/rebuildPolicy.js';
import type { RuntimeProvider } from '../../providers/provider.js';
import type { BudgetPauseRow, Store } from '../../store/store.js';
import { AgentBusyError, BUSY_MESSAGE, freedWithin, heldFor, whileBusy, type Purpose, type Reservation } from '../coordination/busy.js';
import { hibernateAgent, hibernateBlocker, wakeAgent, type HibernateDeps } from './hibernate.js';
import { hibernateAfterMs } from '../../domain/hibernateAfter.js';
import { settleStartsOwedOn } from '../coordination/operations.js';
import { allowEmptyHere } from '../coordination/dockerHold.js';
import { renderRefusedRecently } from '../coordination/renderRefusals.js';
import { folderGoneSinceBuild } from '../coordination/foldersAtBuild.js';
import { stopAndConfirm, UnconfirmedStop } from '../coordination/quiesce.js';
import type { AutoRebuilds } from './autoRebuilds.js';

/**
 * Start, Stop, sleep and wake (HB-0808 step 11): when a stopped agent may
 * start and whether that start is the rebuild it is owed (`startStopped`,
 * which a budget's resume uses too), a Stop under the agent's lifecycle lock,
 * and the sleep a person asks for (hibernate.ts, with the process's
 * `HibernateDeps`). Part of the agent lifecycle service (agentLifecycle.ts).
 * Who may ask, the first checks and the words of every answer are the routes'
 * (src/api/agents/lifecycleRoutes.ts).
 */
export interface Power {
  /** Why this agent may not be started now, or undefined when it may. `reservation`: the caller's own hold. */
  startRefusal(a: Agent | undefined, reservation?: Reservation): string | undefined;
  /**
   * Start a STOPPED agent, or rebuild it when a rebuild is owed or required; `ownerAsked`: the Start button.
   * `stillOwed`: a start an operation owes (operationsResume.ts), judged again once its checks are done, under
   * the agent's lock, and when it is refused, once a Start, Stop or budget pause that held the agent lets go;
   * one no longer owed is not made (`notOwed`), and nothing is said of it.
   * `authorized`: a budget's resume (budgets.ts resumeStillAuthorized), judged under the write lock in the
   * transaction that queues its rebuild, again at the rebuild's turn and at its end (`'rebuilt'`), or right before
   * its runtime starts and again once it answered; false starts nothing, or stops again what it started
   * (HB-1709, HB-1717, HB-1763).
   */
  startStopped(agent: Agent, opts?: StartOptions): Promise<StartResult>;
  /**
   * A person's Stop of a running agent, under its lifecycle lock. `answer` is
   * made from the stopped agent while the lock is still held, and the starts
   * a restart left owed on it are settled before it is let go
   * (settleStartsOwedOn). Throws AgentBusyError when another holder has the agent.
   */
  stopRunning<T>(agentId: string, answer: (stopped: Agent) => T): Promise<{ ok: true; value: T } | { ok: false; error: string }>;
  /** Put it to sleep (hibernate.ts): throws AgentBusyError, or NoLongerSleepy with the reason it may not sleep. */
  hibernate(agent: Agent, why: string): Promise<Agent>;
  /** Wake a sleeping agent (a change made while it slept makes the wake a rebuild). */
  wake(agent: Agent, why: string): Promise<Agent>;
  /** What the idle rule would do with this agent now: the app's "Asleep" explanations. */
  sleepView(agent: Agent): Promise<{ afterMs: number; asleep: boolean; policy: Agent['hibernate'] | null; blocker: string | undefined }>;
  /**
   * Its owner's "Rebuild here, empty" for an agent held while this machine's
   * Docker has none of its agents (HB-1733, coordination/dockerHold.ts): its
   * next setup or rebuild makes a new, empty volume here. False when it is
   * not held.
   */
  allowEmptyHere(agentId: string): boolean;
  /** Ends the waits of owed starts held off by another holder (agentLifecycle.ts stop): each is left owed, for the next boot. */
  stop(): void;
}

/**
 * How long a start an operation owes, refused because its owner's Start or
 * Stop or a budget's pause held the agent, waits for that to let go, to see
 * whether it took the start over (HB-1252 review). Each of them settles the
 * owed start when it is done (settleStartsOwedOn).
 */
const TAKEN_OVER_WAIT_MS = 2 * 60_000;
const TAKES_OVER: ReadonlySet<Purpose> = new Set<Purpose>(['start', 'stop', 'budget-pause']);

/**
 * What came of a start: `notOwed`, a start an operation owed that nobody owes
 * any more (its owner started or stopped the agent meanwhile); `leftOwed`, one
 * deferred by a cut-off budget pause or shutdown while waiting for a holder: still owed, for the next boot, as a death leaves it.
 */
export interface StartResult { ok: boolean; heldFor?: Purpose; rebuilding?: boolean; agent?: Agent; error?: string; notOwed?: true; leftOwed?: true }
export interface StartOptions { ownerAsked?: boolean; stillOwed?: () => boolean; authorized?: (at?: 'rebuilt') => boolean; pause?: BudgetPauseRow }
const NO_LONGER_AUTHORIZED = 'Its budget pause is in force again.';

/** What it needs from the process it runs in. Functions only, so a test hands it fakes. */
export interface PowerDeps {
  store: Store;
  /** The runtime provider of a host (this machine, or a runner). Throws on an unknown host. */
  providerFor: (hostId: string) => RuntimeProvider;
  /** A line to the log AND to the agent's timeline. */
  trace: (agentId?: string) => (event: string, detail: Record<string, unknown>) => void;
  /**
   * The queue's: rebuild in the background (false when it would not).
   * `acceptStart` in the transaction that queues it; `atTurn`, a budget's
   * resume, judged again when its turn comes (HB-1717) and at its end (HB-1763).
   */
  kickRebuild: (agentId: string, opts: { acceptStart: () => boolean; atTurn?: (at?: 'rebuilt') => boolean; pause?: BudgetPauseRow; keepImage?: boolean }) => boolean;
  /** The queue's: a setup or rebuild in flight for the agent, waiting its turn included. */
  isInFlight: (agentId: string) => boolean;
  /** The auto rebuilds': why it needs a rebuild, if it does. */
  rebuildNeedOf: AutoRebuilds['rebuildNeedOf'];
  /** An archive of it is under way (from the click to the state flip). */
  isArchiving: (agentId: string) => boolean;
  /** Its peers are not the ones its last rebuild installed. */
  peersNotInstalled: (agentId: string) => boolean;
  /** The agent settings service's memory limits: its turn, its limits put on its container, its budget told. */
  inLimitsTurn: <T>(agentId: string, fn: () => Promise<T>) => Promise<T>;
  applyCurrentLimits: (agentId: string) => Promise<unknown>;
  tellMemoryBudget: (agentId: string) => Promise<void>;
  /** What runs once a started or woken agent is up (its pins, its browser, its accounts...): settles once all it started has. */
  clearPinsWhenUp: (a: Agent) => Promise<void> | void;
  /** A Stop by a person: a budget's pause of it is no longer the budget's to end. */
  disownPauseOnStop: (agentId: string) => void;
  /** The process's hibernation deps (the idle sweep and the wake poll use the same). */
  hibernateDeps: () => HibernateDeps;
}

/** This rebuild is no change of the owner's: under the `manual` policy it stays on the image the agent runs (HB-2118). */
const FOLDER_GONE = 'a folder it was built with is not there now';

export function createPower(deps: PowerDeps): Power {
  const { store, providerFor, trace, kickRebuild, isInFlight, rebuildNeedOf, isArchiving, peersNotInstalled, inLimitsTurn, applyCurrentLimits, tellMemoryBudget, clearPinsWhenUp, disownPauseOnStop } = deps;
  /** Ends the waits of owed starts for another holder to let go, at stop(). */
  const waits = new AbortController();

  /**
   * Start a STOPPED agent: the Start button, and a budget pause ending
   * (budgets.ts). One that needs a REQUIRED rebuild comes up rebuilt.
   */
  const startRefusal = (agent: Agent | undefined, reservation?: Reservation, requesterId = agent?.ownerId): string | undefined =>
    agent?.runtimeRef ? agentWorkRefusal(agent.id, { start: agent, store, requesterId, reservation, isArchiving, isInFlight })?.message : 'Not found';
  /** Does its container run another image than its pin? Unread is not "another" (rebuildNeedOf leaves pinned agents out). */
  const pinNotRunYet = async (a: Agent): Promise<boolean> => {
    if (!a.image || !a.runtimeRef) return false;
    const prov = providerFor(a.hostId);
    const [running, target] = await Promise.all([prov.info(a.runtimeRef), prov.currentImageInfo(a.image)]).catch(() => [undefined, undefined]);
    return !!running?.imageId && !!target?.imageId && running.imageId !== target.imageId;
  };
  /**
   * Why Start rebuilds it rather than start its container: a change saved for
   * its next start, or peers it has not installed, however they changed (a
   * peer deleted, a change during an operation: HB-0465). The second waits
   * while a rebuild was refused at render a moment ago (HB-0419), as Start's
   * own checks do. Peers are judged only when the owner starts it: a wake for
   * a message, or a budget's resume, starts the container it has, and the
   * peers wait for Start or a Rebuild. And a folder its container was made
   * with that is gone, whoever starts it: Docker would make it, empty and
   * owned by root, at that container's start (HB-2118).
   */
  const folderGone = (agentId: string): boolean => { const a = store.getAgent(agentId); return !!a && folderGoneSinceBuild(store, a); };
  const rebuildOwedAtStart = (agentId: string, ownerAsked: boolean): string | undefined =>
    store.getAgent(agentId)?.rebuildOnStart ? 'a change made while it was down'
      : ownerAsked && !renderRefusedRecently(agentId) && peersNotInstalled(agentId) ? 'its peers changed while it was down'
      : !renderRefusedRecently(agentId) && folderGone(agentId) ? FOLDER_GONE
      : undefined;
  const startStopped = async (agent: Agent, opts: StartOptions = {}): Promise<StartResult> => {
    // Owed by an operation, and taken over since (its owner's Start or Stop,
    // a budget's pause, settleStartsOwedOn) during the checks below, which ask
    // the machine and may take a while: not made, and nothing said (HB-1252).
    const notOwed = (): boolean => !!opts.stillOwed && !opts.stillOwed();
    // A failed settlement leaves the start owed. Check again after slow
    // provider calls, including before a rebuild that would start the agent.
    const pausePending = () => (!opts.ownerAsked || !!opts.stillOwed) && store.agentHold(agent.id, 'budget-pause') !== undefined;
    // Refused (`holder`: what holds the agent, when that is why). An owed
    // start taken over says nothing, whatever refused it: whoever took it over
    // wrote its words. One its owner's Start or Stop, or a budget's pause, held
    // off is judged again once that lets go (each settles the owed start
    // before it does, or just after: the setImmediate), which may be before
    // the checks below or once they are done (HB-1252 review); still owed
    // then, the refusal as before.
    const refused = async (why: string, holder: Purpose | undefined): Promise<StartResult> => {
      if (notOwed()) return { ok: false, notOwed: true };
      if (opts.stillOwed && holder && TAKES_OVER.has(holder)) {
        const freed = await freedWithin(agent.id, TAKEN_OVER_WAIT_MS, waits.signal);
        if (waits.signal.aborted) return { ok: false, leftOwed: true };
        if (freed) {
          await new Promise((r) => setImmediate(r));
          if (notOwed()) return { ok: false, notOwed: true };
        }
      }
      if (pausePending()) return { ok: false, leftOwed: true };
      return { ok: false, error: why, ...(opts.stillOwed && holder && { heldFor: holder }) };
    };
    if (pausePending()) return { ok: false, leftOwed: true };
    { const why = startRefusal(agent); if (why) return refused(why, why === BUSY_MESSAGE ? heldFor(agent.id) : undefined); }
    // A stopped agent is never rebuilt on the machine's own initiative (a
    // rebuild starts it). Starting it is the moment: one that needs a
    // REQUIRED rebuild comes up rebuilt instead of as it was, and so does one
    // with a change waiting for this start, whatever the machine's policy: the
    // change is the owner's own, and the old container does not have it (HB-0411).
    const owed = rebuildOwedAtStart(agent.id, !!opts.ownerAsked);
    const reasons: string[] = owed ? [owed] : [];
    // Refused at render time a moment ago (HB-0419), and nothing was owed: the
    // container it has still works, so this press starts it as it is.
    const mayBeRebuilt = reasons.length > 0 || !renderRefusedRecently(agent.id);
    // Pinned while it ran with the rebuild put off: the pin is the owner's too (HB-0441).
    if (mayBeRebuilt && !reasons.length && await pinNotRunYet(agent)) reasons.push('it is pinned to an image it does not run yet');
    if (mayBeRebuilt && !reasons.length && rebuildPolicy() !== 'manual') {
      const need = await rebuildNeedOf(agent).then((r) => r?.need, () => undefined);
      if (need?.level === 'required') reasons.push(...need.reasons);
    }
    if (reasons.length) {
      if (pausePending()) return { ok: false, leftOwed: true };
      if (notOwed()) return { ok: false, notOwed: true };
      // Judged again after that wait: an Archive or a Delete may have begun.
      const why = startRefusal(store.getAgent(agent.id), undefined, agent.ownerId);
      if (why) return refused(why, why === BUSY_MESSAGE ? heldFor(agent.id) : undefined);
      let endedPause = false;
      let unauthorized = false;
      const queued = kickRebuild(agent.id, { acceptStart: () => {
        if (pausePending() || notOwed()) return false;
        if (opts.authorized && !opts.authorized()) { unauthorized = true; return false; }
        // In the transaction that queues its rebuild: a crash before the reply still leaves this month's pause ended.
        if (opts.ownerAsked && !opts.stillOwed) endedPause = recordOwnerStart(store, agent.id, new Date().toISOString());
        return true;
      }, atTurn: opts.authorized, pause: opts.pause, keepImage: owed === FOLDER_GONE && rebuildPolicy() === 'manual' });
      if (queued) {
        if (endedPause) trace(agent.id)('budget.started_by_hand', {});
        trace(agent.id)('rebuild.on_start', { reasons });
        return { ok: true, rebuilding: true, agent: store.getAgent(agent.id)! };
      }
      if (notOwed()) return { ok: false, notOwed: true };
      if (pausePending()) return { ok: false, leftOwed: true };
      if (unauthorized) return { ok: false, error: NO_LONGER_AUTHORIZED };
      // Never its old container in place of a rebuild that was owed: that may
      // still hold a bot it gave back (rebuildAfterHandover).
      if (store.getAgent(agent.id)?.rebuildOnStart) return { ok: false, error: BUSY_MESSAGE };
    }
    const markRunning = () => {
      store.setHibernated(agent.id, null);
      return store.setAgentState(agent.id, 'RUNNING');
    };
    // A budget's resume no longer authorized once its runtime answered the
    // start (HB-1717): its container is stopped again, under the Start's lock,
    // and the record never says RUNNING. Before, it ran over its budget until
    // the next pass stopped it. One that cannot be confirmed stopped is
    // recorded as running, as it may be, so that pass stops it as it stops any
    // running agent over its budget. Never counted as a resume.
    const calledOff = async (provider: RuntimeProvider, ref: string): Promise<StartResult> => {
      const stopped = await stopAndConfirm(provider, ref).then(() => true, (err: unknown) => {
        if (err instanceof UnconfirmedStop) return false;
        throw err;
      });
      if (!stopped) store.transact(markRunning, 'immediate');
      trace(agent.id)('budget.resume_called_off', { stopped });
      return { ok: false, error: NO_LONGER_AUTHORIZED };
    };
    // Under the agent's lifecycle lock, as Archive, Rebuild and Move are, and
    // judged again once it is held. Without it an Archive could take the lock
    // during the docker start, stop the container, give the bot back and mark
    // it ARCHIVED — and then this start brought the runtime up, still holding
    // the token of a bot another agent might lease next (#10).
    let r: StartResult;
    try {
      r = await whileBusy(agent.id, 'start', async (reservation): Promise<StartResult> => {
        if (notOwed()) return { ok: false, notOwed: true };
        const now = store.getAgent(agent.id);
        const why = startRefusal(now, reservation, agent.ownerId);
        if (why) return { ok: false, error: why };
        // A change saved for its next start during the checks above.
        if (now?.rebuildOnStart) return { ok: false, error: 'A change was just saved for it. Press Start again.' };
        // Its cap and swap allowance as they are now, as a wake does (swap.ts).
        const provider = providerFor(now!.hostId);
        await inLimitsTurn(agent.id, () => applyCurrentLimits(agent.id));
        if (notOwed()) return { ok: false, notOwed: true };
        if (pausePending()) return { ok: false, leftOwed: true };
        // A budget's resume, judged as it is now, after the checks' waits (HB-1709).
        if (opts.authorized && !store.transact(opts.authorized, 'immediate')) return { ok: false, error: NO_LONGER_AUTHORIZED };
        // Its owner's Start is kept before the runtime is asked: a restart
        // after the container started and before the record below left a
        // running agent whose budget pause the next pass enforced again. That
        // pass settles one left against the runtime (budgets.ts, HB-1709). A
        // start that throws leaves it too: the container may be up.
        const askedAt = new Date().toISOString();
        const ownerStart = opts.ownerAsked && !opts.stillOwed
          ? JSON.stringify({ at: askedAt, ref: now!.runtimeRef!, host: now!.hostId } satisfies OwnerStartIntent) : undefined;
        if (ownerStart) store.setAgentHold(agent.id, 'owner-start', ownerStart);
        await provider.start(now!.runtimeRef!);
        // Recorded with the Start, in the transaction that says RUNNING: a crash before the reply still leaves this month's pause ended.
        // A budget's resume is judged again there, now that its runtime answered: a budget lowered, or
        // a pause put in this one's place, while the container started (HB-1717).
        const recorded = store.transact(() => {
          if (opts.authorized && !opts.authorized()) return undefined;
          const started = markRunning();
          const endedPause = !!ownerStart && recordOwnerStart(store, agent.id, askedAt);
          if (ownerStart) store.clearAgentHold(agent.id, 'owner-start', ownerStart);
          return { started, endedPause };
        }, 'immediate');
        if (!recorded) return calledOff(provider, now!.runtimeRef!);
        if (recorded.endedPause) trace(agent.id)('budget.started_by_hand', {});
        return { ok: true, agent: recorded.started };
      });
    } catch (err) {
      // Held by another since the checks: was "Another operation is already
      // running", as a failed start, for one its owner's Start, or the
      // rebuild that Start began, had taken over (HB-1252 review).
      if (err instanceof AgentBusyError) return refused(err.userMessage, err.heldFor);
      throw err;
    }
    // After the store says RUNNING and the lock is let go, as a wake does:
    // what runs once it is up (the limits check among it) skips busy agents.
    // Its budget too (tellMemoryBudget): a cap changed while it was down
    // went on its container above, but its AGENTS.md still says the old
    // one, and its environment keeps the cap it was made with, so the live
    // words. A section that already says its cap is left as it is.
    // Not awaited, but each is the stop's drain's until it ends: dropped, it
    // could go on after the providers were disposed and the database closed
    // (HB-1698).
    if (r.ok && r.agent) {
      const started = r.agent;
      void trackedWork(async () => { await clearPinsWhenUp(started); }).catch(() => undefined);
      void trackedWork(() => tellMemoryBudget(started.id)).catch(() => undefined);
    }
    return r;
  };

  // Under the agent's lifecycle lock, as Archive, Rebuild and Move are: an
  // Archive or a Start arriving during the docker stop is refused as busy,
  // instead of finishing underneath it (#10).
  const stopRunning = <T,>(agentId: string, answer: (stopped: Agent) => T): Promise<{ ok: true; value: T } | { ok: false; error: string }> =>
    whileBusy(agentId, 'stop', async (): Promise<{ ok: true; value: T } | { ok: false; error: string }> => {
      const now = store.getAgent(agentId);
      if (!now?.runtimeRef || now.state !== 'RUNNING') {
        return { ok: false, error: `Cannot stop while ${now?.state ?? 'DELETED'}` };
      }
      // The stop is its owner's, in the store before the docker stop: a
      // restart during that stop left the budget's pause the budget's, the
      // container stopped (reconcile records it at the start), and the next
      // pass started the agent at the pause's end (HB-1480). One that does
      // not stop it leaves it running, which a pass judges as before.
      disownPauseOnStop(now.id);
      // A tools refresh left a start owed: this Stop wins even if the process
      // ends after Docker stops it but before the stopped state is stored.
      store.clearAgentHold(now.id, 'ops-tools-restart');
      await providerFor(now.hostId).stop(now.runtimeRef);
      const stopped = store.setAgentState(now.id, 'STOPPED');
      // Stopped on purpose: a start a restart left owed is not to undo it
      // (HB-0980). Settled before the lock is let go, as a Start's is: an owed
      // start this lock held off then finds it taken over (HB-1252 review).
      settleStartsOwedOn(store, now.id, 'owner-stop');
      return { ok: true, value: answer(stopped) };
    });

  return {
    startRefusal, startStopped, stopRunning,
    stop: () => waits.abort(),
    hibernate: (agent, why) => hibernateAgent(deps.hibernateDeps(), agent, why),
    wake: (agent, why) => wakeAgent(deps.hibernateDeps(), agent, why),
    sleepView: async (agent) => {
      const afterMs = hibernateAfterMs();
      return { afterMs, asleep: !!agent.hibernatedAt, policy: agent.hibernate ?? null,
        blocker: afterMs ? await hibernateBlocker(deps.hibernateDeps(), agent, Date.now(), afterMs) : 'hibernation is off on this machine (HATCHABOT_HIBERNATE_AFTER)' };
    },
    allowEmptyHere: (agentId) => {
      const allowed = allowEmptyHere(store, agentId);
      if (allowed) trace(agentId)('docker.empty_here', {});
      return allowed;
    },
  };
}

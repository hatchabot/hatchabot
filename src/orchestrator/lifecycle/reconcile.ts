import type { AppShutdown } from '../../util/appShutdown.js';
import type { RuntimeProvider } from '../../providers/provider.js';
import { confirmHibernateStop, STOP_UNCONFIRMED } from '../../store/hibernateMark.js';
import type { Store } from '../../store/store.js';
import type { Agent, Host } from '../../domain/types.js';
import type { RuntimeStatus } from '../../providers/provider.js';
import { agentWorkRefusal } from '../coordination/agentWork.js';
import { copyOf, copyUnderWay, noteCopying, DOCKER_HOLD, dockerHoldOf, holdOnDocker, isThisMachine, liveForHold, releaseDockerHold, RUNTIME_MISSING_REASON, SETUP_PURGED, type DockerHoldStore } from '../coordination/dockerHold.js';
import { underWay } from '../../util/queues.js';

/** Why reconcile marks an agent FAILED whose container is gone: the doctor tells it from a first setup that failed (HB-1732 review 2). */
export { RUNTIME_MISSING_REASON };

/* A missing or dead runtime cannot wake. Record the reason and retire its sleep together. */
export function markRuntimeFailure(store: Pick<Store, 'transact' | 'setAgentState' | 'setHibernated'>, agentId: string, status: Extract<RuntimeStatus, { phase: 'absent' | 'error' }>): void {
  const reason = status.phase === 'absent' ? RUNTIME_MISSING_REASON : `The runtime reported an error: ${status.message}`;
  store.transact(() => {
    if (store.setAgentState(agentId, 'FAILED', reason).hibernatedAt) store.setHibernated(agentId, null);
  });
}

/** What reconcile is told by the process it runs in. */
export interface ReconcileOptions {
  /** The docker context this machine's Docker is asked on, for the words of a hold (HB-1733): the one the start pinned, or DOCKER_CONTEXT. */
  dockerContext?: () => string | undefined;
  /**
   * A held agent let go whose setup waits to run: parked on its bot with the
   * answer in, its setup refused by the hold. Its setup is queued
   * (`provisionWhenFree`), as nothing else runs it until a restart (HB-1739
   * review 1 #7).
   */
  setupWaits?: (agentId: string) => void;
  /**
   * An agent it marked running, its container found up (a start it was not
   * told of, or a setup or rebuild whose end a restart cut off): what
   * follows a start, once its gateway answers (the after-start's
   * startHooksFor), so the app install waiting for it runs, as after Start.
   * Nothing ran it until the next start of Hatchabot (HB-1756).
   */
  markedRunning: (agentId: string) => void;
}

/**
 * Boot-time truth sync: the registry's idea of each agent vs what the runtime
 * provider actually reports. Containers auto-restart with the box
 * (`--restart unless-stopped`) while the control plane's DB is frozen at
 * whatever it last wrote — after a reboot or crash the two can disagree, and
 * a lying status chip is worse than a red one.
 *
 * Rules are deliberately conservative: reconcile only mends states, it never
 * starts or destroys runtimes on its own.
 */
/**
 * Runs at boot AND on a timer. Docker's `--restart unless-stopped` covers a
 * process that exits; nothing covers a container that is up but wedged, which
 * is why the health bit is read rather than just the phase.
 */
export function startReconcileLoop(
  store: Store,
  providers: Providers,
  log: (event: string, detail: Record<string, unknown>) => void,
  /** How often: the start reads HATCHABOT_RECONCILE_MS for it (src/api/bootSchedules.ts, `startReconcile`). */
  intervalMs: number,
  /** A sweep already under way (the boot one, whose wait is time-boxed but not the sweep): counted as in flight until it settles (night review). */
  inFlight: Promise<unknown> | undefined,
  shutdown: AppShutdown | undefined,
  opts: ReconcileOptions,
): NodeJS.Timeout {
  const running = underWay();
  if (inFlight) void inFlight.catch(() => {}).finally(running.enter());
  const tick = async () => {
    const sweep = running.tryEnter();
    if (!sweep) return; // never overlap a slow sweep with the next one
    try {
      const work = () => reconcileAgents(store, providers, log, opts);
      await (shutdown ? shutdown.run(work) : work());
    } catch (err) {
      log('reconcile.loop_error', { error: String(err) });
    } finally {
      sweep();
    }
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return shutdown ? shutdown.timer(timer) : timer;
}

/** Findings a sweep repeats every two minutes while they last. */
const REPEATING = new Set(['reconcile.unhealthy', 'reconcile.host_unreachable', 'reconcile.error', 'reconcile.hold_kept']);

/**
 * Reconcile's log: the journal, and — for a finding about one agent — that
 * agent's timeline (Activity, the Setup log). It was journal-only, so "found
 * stopped" or "its container is gone" never reached the page. A finding the
 * sweep repeats (a wedged gateway, a runner asleep) is written once while it
 * lasts, not 30 times an hour over the agent's history (the timeline keeps
 * 200 lines).
 */
export function reconcileEventLog(
  store: Store,
  journal: (event: string, detail: Record<string, unknown>) => void,
): (event: string, detail: Record<string, unknown>) => void {
  return (event, detail) => {
    journal(event, detail);
    const id = typeof detail.agentId === 'string' ? detail.agentId : undefined;
    if (!id) return;
    try {
      if (REPEATING.has(event) && store.lastEventFor(id)?.event === event) return;
      store.recordEvent(id, event, detail);
    } catch {
      /* a timeline write must never break the sweep */
    }
  };
}

/**
 * The providers by name, or a resolver per host. A runner's provider is built
 * from its stored Docker endpoint (resolveProvider), not registered by name —
 * so with the map alone every agent on a runner was skipped: never marked
 * stopped, failed or running again (2026-10-06).
 */
export type Providers = Map<string, RuntimeProvider> | ((host: Host) => RuntimeProvider | undefined);

export async function reconcileAgents(
  store: Store,
  providers: Providers,
  log: (event: string, detail: Record<string, unknown>) => void,
  opts: ReconcileOptions,
): Promise<void> {
  const resolve = (host: Host): RuntimeProvider | undefined => (typeof providers === 'function' ? providers(host) : providers.get(host.provider));
  // Before any agent is judged by its container: a Docker that has none of
  // this machine's agents is not where they are (HB-1733).
  const all = store.listAllActiveAgents();
  await sweepDockerHolds(store, all, resolve, log, opts.dockerContext, opts.setupWaits);
  for (const listed of all) {
    // RE-READ, never trust the listing. A sweep is one docker call per agent
    // and takes tens of seconds on a real fleet, so by the time we reach agent
    // #30 the row we listed can be a minute old. An agent that was mid-setup
    // when the sweep started — no runtime_ref yet, state PROVISIONING — has
    // since finished and gone RUNNING, and judging it on the stale copy marked
    // a working agent "Setup was interrupted" 21 seconds after it reported
    // healthy. The busy flag doesn't save us here: it was correctly cleared
    // when provisioning finished. It's the DATA that aged, not the lock.
    const agent = store.getAgent(listed.id);
    if (!agent || agent.state === 'DELETED') continue;
    // An agent mid-provision/rebuild/import looks broken to docker by
    // definition. Judging it here is how a healthy import got marked FAILED.
    if (agentWorkRefusal(agent.id)) continue;
    // Nor one whose long operation is on disk and not over (operations.ts): an
    // interrupted move or import is settled by resumeOperations on purpose,
    // and a held one waits for its owner — judging it here (FAILED "Setup was
    // interrupted — tap Retry") is how a half-imported agent got started.
    if (store.unsettledOperationFor(agent.id, true)) continue;
    // ARCHIVED is a deliberate resting state: stopped on purpose, no bot, and
    // possibly no container at all if the box was pruned. Every rule below
    // would read that as damage and "mend" it into FAILED or RUNNING.
    if (agent.state === 'ARCHIVED') continue;
    // Held: judged by the sweep above, by whether its volume is there, not by
    // its container, which is not on this Docker either (HB-1733).
    if (dockerHoldOf(store, agent.id)) continue;
    try {
      const host = store.getHost(agent.hostId);
      const provider = host && resolve(host);
      if (!provider) continue;

      if (!agent.runtimeRef) {
        applyReconcileRule(store, agent, undefined, log);
        continue;
      }

      const inspectedAt = Date.now();
      const status = await provider.status(agent.runtimeRef);
      const silent = agent.state === 'RUNNING' && status.phase === 'running' && !status.healthy;
      const startedAt = silent ? (await provider.info(agent.runtimeRef).catch(() => undefined))?.startedAt : undefined;
      // The docker calls above are their own staleness window — a Start, Rebuild or
      // Delete can begin and finish inside it. Anything that moved underneath
      // us is judged on the NEXT sweep, with a status that matches the row.
      // The host and the row's last write count too: a move to another
      // machine keeps the same runtimeRef and ends RUNNING again, so only
      // those show that this status came from the host it LEFT — where the
      // runtime is now rightly absent (#13).
      const now = store.getAgent(agent.id);
      if (
        !now ||
        agentWorkRefusal(agent.id) ||
        !!store.unsettledOperationFor(agent.id, true) ||
        now.state !== agent.state ||
        now.hostId !== agent.hostId ||
        now.runtimeRef !== agent.runtimeRef ||
        now.updatedAt !== agent.updatedAt ||
        now.hibernateSleepId !== agent.hibernateSleepId ||
        !!now.pendingAction !== !!agent.pendingAction ||
        !!dockerHoldOf(store, agent.id)
      ) {
        continue;
      }
      applyReconcileRule(store, agent, status, log, inspectedAt);
      // Docker down, or starting it again after a crash (its restarts are said by themselves), says nothing of its gateway.
      if (status.phase !== 'unknown' && status.phase !== 'starting') noteGateway(store, agent.id, silent, startedAt);
      if (agent.state !== 'RUNNING' && store.getAgent(agent.id)?.state === 'RUNNING') opts.markedRunning(agent.id);
    } catch (err) {
      log('reconcile.error', { agentId: agent.id, error: String(err) });
    }
  }
}

/**
 * How many sweeps in a row a running agent's gateway misses before the app says so: one look has 2.5 seconds, and a busy
 * machine, or an agent still coming up, can take longer than that.
 */
const MISSES_BEFORE_SAID = 3;
/** What is kept of a gateway that does not answer (`agent_holds`, 'not-answering'): its first and last miss, and how many in a row. */
interface Silence { since: string; last: string; misses: number }

/** One sweep's look at a gateway. The count ends when it answers or no longer runs, and starts again with its container. */
function noteGateway(store: Pick<Store, 'agentHold' | 'setAgentHold' | 'clearAgentHold'>, agentId: string, silent: boolean, startedAt?: string): void {
  const kept = store.agentHold(agentId, 'not-answering');
  if (!silent) { if (kept) store.clearAgentHold(agentId, 'not-answering'); return; }
  const was = kept ? JSON.parse(kept) as Silence : undefined, now = new Date().toISOString();
  const goesOn = was && !(startedAt && startedAt > was.last);
  store.setAgentHold(agentId, 'not-answering', JSON.stringify({ since: goesOn ? was.since : now, last: now, misses: goesOn ? was.misses + 1 : 1 } satisfies Silence));
}

/**
 * Since when an agent's gateway has not answered, once enough sweeps in a row missed it: its container is up, and OpenClaw
 * in it hangs. Only the timeline said so, and its tile went on saying Ready (HB-2147). `startedAt`: when the container it
 * has now started; a miss from before that says nothing of it.
 */
export function notAnsweringSince(kept: string | undefined, startedAt?: string): string | undefined {
  if (!kept) return undefined;
  const { since, last, misses } = JSON.parse(kept) as Silence;
  return misses >= MISSES_BEFORE_SAID && !(startedAt && startedAt > last) ? since : undefined;
}

/**
 * Reconcile's rules for one agent, given what its machine reports
 * (`undefined`: it has no runtime yet). Also how an interrupted rebuild or
 * setup is settled after a restart (operationsResume.ts): the same rules,
 * applied on purpose, with the outcome recorded on the operation. Returns
 * 'unknown' when the machine does not answer (nothing is judged).
 */
export function applyReconcileRule(
  store: Store,
  agent: Agent,
  status: RuntimeStatus | undefined,
  log: (event: string, detail: Record<string, unknown>) => void,
  inspectedAt = Date.now(),
): 'judged' | 'unknown' {
  const s = agent.state;
  if (!status) {
    // Parked on a human step (bot token) is a legitimate resting state.
    if (s === 'PROVISIONING' && !agent.pendingAction) {
      store.setAgentState(agent.id, 'FAILED', 'Setup was interrupted — tap Retry.');
      log('reconcile.interrupted', { agentId: agent.id });
    }
    return 'judged';
  }

  // Docker unreachable: leave every agent exactly as it is. Guessing here
  // is how a healthy fleet gets marked FAILED after a reboot.
  if (status.phase === 'unknown') {
    log('reconcile.host_unreachable', { agentId: agent.id });
    return 'unknown';
  }

  if (
    status.phase === 'absent' &&
    // Parked on a human step: a failed setup's rollback removed the container
    // and left its ref on the record, and it is waiting on them, as above (HB-0414).
    (s === 'RUNNING' || s === 'STOPPED' || (s === 'PROVISIONING' && !agent.pendingAction) || s === 'REBUILDING')
  ) {
    markRuntimeFailure(store, agent.id, status);
    log('reconcile.runtime_missing', { agentId: agent.id, was: s });
  } else if (status.phase === 'running' && s === 'STOPPED') {
    // Docker stop -t 10 can still be in flight after its reply is lost.
    if (agent.hibernateMark === STOP_UNCONFIRMED && inspectedAt - Date.parse(agent.updatedAt) < 10_000) return 'unknown';
    store.setAgentState(agent.id, 'RUNNING');
    log('reconcile.marked_running', { agentId: agent.id });
  } else if ((status.phase === 'starting' || (status.phase === 'running' && !status.healthy)) && (s === 'REBUILDING' || (s === 'PROVISIONING' && !agent.pendingAction))) {
    // A container that is up is not a finished setup: cut off before its
    // gateway answered (the health step), it may never have. Retry reuses
    // the volume and runs the steps again (#90). Nor is one that keeps
    // quitting, seen between two tries (HB-2095).
    store.setAgentState(agent.id, 'FAILED', s === 'REBUILDING' ? 'The rebuild was interrupted — tap Retry.' : 'Setup was interrupted — tap Retry.');
    log('reconcile.interrupted', { agentId: agent.id, was: s, unhealthy: true });
  } else if (status.phase === 'running' && s === 'REBUILDING') {
    // Rebuild finished but the control plane died before recording it.
    store.setAgentState(agent.id, 'RUNNING');
    log('reconcile.marked_running', { agentId: agent.id, was: s });
  } else if (status.phase === 'running' && s === 'PROVISIONING' && !agent.pendingAction) {
    // Provisioning finished but the control plane died before recording it:
    // its gateway answers.
    store.setAgentState(agent.id, 'RUNNING');
    log('reconcile.marked_running', { agentId: agent.id, was: s });
  } else if (status.phase === 'stopped' && s === 'STOPPED' && agent.hibernateMark === STOP_UNCONFIRMED && agent.hibernateSleepId) {
    confirmHibernateStop(store, agent.id, agent.hibernateSleepId);
  } else if (status.phase === 'stopped' && s === 'RUNNING') {
    store.setAgentState(agent.id, 'STOPPED');
    log('reconcile.marked_stopped', { agentId: agent.id });
  } else if (status.phase === 'stopped' && s === 'REBUILDING') {
    store.setAgentState(agent.id, 'FAILED', 'The rebuild was interrupted — tap Retry.');
    log('reconcile.interrupted', { agentId: agent.id, was: s });
  } else if (status.phase === 'stopped' && s === 'PROVISIONING' && !agent.pendingAction) {
    store.setAgentState(agent.id, 'FAILED', 'Setup was interrupted — tap Retry.');
    log('reconcile.interrupted', { agentId: agent.id });
  } else if (status.phase === 'running' && s === 'RUNNING' && !status.healthy) {
    // The container is up but its gateway isn't answering — the way an
    // agent actually dies. Said on the agent once it lasts (noteGateway).
    log('reconcile.unhealthy', { agentId: agent.id });
  } else if (status.phase === 'error' && (s === 'RUNNING' || (s === 'STOPPED' && agent.hibernatedAt))) {
    markRuntimeFailure(store, agent.id, status);
    log('reconcile.runtime_error', { agentId: agent.id, message: status.message });
  } else if (status.phase === 'error' && (s === 'REBUILDING' || (s === 'PROVISIONING' && !agent.pendingAction))) {
    // A setup or rebuild cut off with its container dead: left busy, it sat
    // there for good — every sweep judged nothing (audit #083).
    store.setAgentState(agent.id, 'FAILED', `${s === 'REBUILDING' ? 'The rebuild' : 'Setup'} was interrupted and its runtime reported an error (${status.message}) — tap Retry.`);
    log('reconcile.interrupted', { agentId: agent.id, was: s, message: status.message });
  }
  return 'judged';
}

/**
 * This machine's agents held while its Docker has none of them, and let go
 * once it has theirs (HB-1733; coordination/dockerHold.ts). Once a sweep,
 * one listing of each Docker's volumes: this machine's agents (not deleted or
 * being deleted, with a runtime, not on a runner), as the nightly backup and
 * the doctor count them (`localAgentVolumes`). When the Docker answers and
 * has a volume for none of them, each that is live is held: all but one
 * whose first setup failed and purged its volume (`liveForHold`; one held
 * already stays counted). When it has some, each held agent whose own volume
 * is there is let go, and each live one whose own volume is not is held by
 * itself (HB-1739: its Retry would make an empty volume under its name, which
 * the nightly backup then took for its newest copy), with words of its own
 * volume; one busy or in a long operation is left to that run's own look
 * (`volumeHoldLeft`) or the next pass, as a hold already kept stays. A held
 * agent whose volume is there is not let go while a container that is not
 * Hatchabot's has that volume mounted (`copyUnderWay`, HB-1743): a copy into
 * it made by hand, perhaps not finished. A first
 * setup's purge mark whose volume is there (an older release's Retry made it)
 * goes. A Docker that does not answer decides nothing. A hold on an agent
 * that is no longer this machine's (moved to a runner, deleted) or has no
 * runtime is let go first: no later pass would.
 */
export async function sweepDockerHolds(
  store: DockerHoldStore & Pick<Store, 'getHost'>,
  /** The sweep's listing of the agents (Store.listAllActiveAgents). */
  listed: readonly Agent[],
  resolve: (host: Host) => RuntimeProvider | undefined,
  log: (event: string, detail: Record<string, unknown>) => void,
  dockerContext?: () => string | undefined,
  setupWaits?: (agentId: string) => void,
): Promise<void> {
  for (const { agentId } of store.agentHolds(DOCKER_HOLD)) {
    const a = store.getAgent(agentId);
    const host = a ? store.getHost(a.hostId) : undefined;
    if (a && a.state !== 'DELETED' && a.runtimeRef && host && isThisMachine(host)) continue;
    try {
      if (releaseDockerHold(store, agentId)) log('reconcile.docker_released', { agentId, why: 'not on this machine' });
    } catch (err) { log('reconcile.error', { agentId, error: String(err) }); }
  }
  const byProvider = new Map<RuntimeProvider, Agent[]>();
  for (const a of listed) {
    if (a.state === 'DELETING' || !a.runtimeRef) continue;
    const host = store.getHost(a.hostId);
    if (!host || !isThisMachine(host)) continue;
    const provider = resolve(host);
    if (!provider) continue;
    byProvider.set(provider, [...(byProvider.get(provider) ?? []), a]);
  }
  for (const [provider, agents] of byProvider) {
    let there: Set<string>;
    try {
      there = await provider.volumesThere(agents.map((a) => a.runtimeRef!));
    } catch {
      continue; // not answered: nothing is decided, and each agent's own check says so
    }
    // Not a busy one's: its own run sets or clears it, and this listing may be from before its purge (review 2).
    for (const a of agents) {
      if (there.has(a.runtimeRef!) && !agentWorkRefusal(a.id) && store.agentHold(a.id, SETUP_PURGED) !== undefined) store.clearAgentHold(a.id, SETUP_PURGED);
    }
    if (there.size) {
      for (const a of agents) {
        if (!there.has(a.runtimeRef!) || !dockerHoldOf(store, a.id)) continue;
        try {
          // Its volume there from a copy's first byte: kept while a container that is not Hatchabot's has it (HB-1743).
          const kept = await copyUnderWay(provider, a.runtimeRef!);
          if (kept) {
          log('reconcile.hold_kept', { agentId: a.id, ...kept });
          // Its reason, and every refusal, name the containers that can still write (S14 review 1 #2).
          // With the context Hatchabot is on now, which they are on, not the one it was held on (S14 review 2 #1).
          if ('others' in kept) noteCopying(store, a.id, kept.others, provider.dockerContext());
          continue;
        }
          if (!releaseDockerHold(store, a.id)) continue;
          log('reconcile.docker_released', { agentId: a.id });
          // Parked on its bot with the answer in, its setup refused while held: run it now.
          const now = store.getAgent(a.id);
          if (now?.state === 'PROVISIONING' && now.pendingAction?.received) setupWaits?.(a.id);
        } catch (err) { log('reconcile.error', { agentId: a.id, error: String(err) }); }
      }
    }
    // A first setup that failed purged its volume: neither counted nor held (its Retry is a first setup again).
    const counted = agents.filter((a) => liveForHold(store, a, there.size > 0));
    if (!counted.length) continue;
    const context = dockerContext?.();
    if (there.size) {
      // Some of them there: each whose own volume is not is held by itself (HB-1739).
      for (const a of counted) {
        if (there.has(a.runtimeRef!) || agentWorkRefusal(a.id) || store.activeOperationFor(a.id)) continue;
        try {
          if (holdOnDocker(store, a, context, { alone: true, copy: copyOf(provider, a) })) log('reconcile.volume_held', { agentId: a.id, was: a.state, ...(context ? { context } : {}), there: there.size });
        } catch (err) { log('reconcile.error', { agentId: a.id, error: String(err) }); }
      }
      continue;
    }
    for (const a of counted) {
      try {
        if (holdOnDocker(store, a, context)) log('reconcile.docker_held', { agentId: a.id, was: a.state, ...(context ? { context } : {}), agents: counted.length });
      } catch (err) { log('reconcile.error', { agentId: a.id, error: String(err) }); }
    }
  }
}

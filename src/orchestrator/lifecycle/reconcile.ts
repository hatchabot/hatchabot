import type { RuntimeProvider } from '../../providers/provider.js';
import type { Store } from '../../store/store.js';
import type { Agent, Host } from '../../domain/types.js';
import type { RuntimeStatus } from '../../providers/provider.js';
import { isBusy } from '../coordination/busy.js';
import { underWay } from '../../util/queues.js';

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
  intervalMs = Number(process.env.HATCHABOT_RECONCILE_MS ?? 120_000),
  /** A sweep already under way (the boot one, whose wait is time-boxed but not the sweep): counted as in flight until it settles (night review). */
  inFlight?: Promise<unknown>,
): NodeJS.Timeout {
  const running = underWay();
  if (inFlight) void inFlight.catch(() => {}).finally(running.enter());
  const tick = async () => {
    const sweep = running.tryEnter();
    if (!sweep) return; // never overlap a slow sweep with the next one
    try {
      await reconcileAgents(store, providers, log);
    } catch (err) {
      log('reconcile.loop_error', { error: String(err) });
    } finally {
      sweep();
    }
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return timer;
}

/** Findings a sweep repeats every two minutes while they last. */
const REPEATING = new Set(['reconcile.unhealthy', 'reconcile.host_unreachable', 'reconcile.error']);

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
): Promise<void> {
  for (const listed of store.listAllActiveAgents()) {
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
    if (isBusy(agent.id)) continue;
    // Nor one whose long operation is on disk and not over (operations.ts): an
    // interrupted move or import is settled by resumeOperations on purpose,
    // and a held one waits for its owner — judging it here (FAILED "Setup was
    // interrupted — tap Retry") is how a half-imported agent got started.
    if (store.activeOperationFor(agent.id)) continue;
    // ARCHIVED is a deliberate resting state: stopped on purpose, no bot, and
    // possibly no container at all if the box was pruned. Every rule below
    // would read that as damage and "mend" it into FAILED or RUNNING.
    if (agent.state === 'ARCHIVED') continue;
    try {
      const host = store.getHost(agent.hostId);
      const provider = host && (typeof providers === 'function' ? providers(host) : providers.get(host.provider));
      if (!provider) continue;

      if (!agent.runtimeRef) {
        applyReconcileRule(store, agent, undefined, log);
        continue;
      }

      const status = await provider.status(agent.runtimeRef);
      // The docker call above is its own staleness window — a Start, Rebuild or
      // Delete can begin and finish inside it. Anything that moved underneath
      // us is judged on the NEXT sweep, with a status that matches the row.
      // The host and the row's last write count too: a move to another
      // machine keeps the same runtimeRef and ends RUNNING again, so only
      // those show that this status came from the host it LEFT — where the
      // runtime is now rightly absent (#13).
      const now = store.getAgent(agent.id);
      if (
        !now ||
        isBusy(agent.id) ||
        !!store.activeOperationFor(agent.id) ||
        now.state !== agent.state ||
        now.hostId !== agent.hostId ||
        now.runtimeRef !== agent.runtimeRef ||
        now.updatedAt !== agent.updatedAt ||
        !!now.pendingAction !== !!agent.pendingAction
      ) {
        continue;
      }
      applyReconcileRule(store, agent, status, log);
    } catch (err) {
      log('reconcile.error', { agentId: agent.id, error: String(err) });
    }
  }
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
    store.setAgentState(agent.id, 'FAILED', 'The agent runtime is missing — tap Retry to rebuild it.');
    log('reconcile.runtime_missing', { agentId: agent.id, was: s });
  } else if (status.phase === 'running' && s === 'STOPPED') {
    store.setAgentState(agent.id, 'RUNNING');
    log('reconcile.marked_running', { agentId: agent.id });
  } else if (status.phase === 'running' && !status.healthy && (s === 'REBUILDING' || (s === 'PROVISIONING' && !agent.pendingAction))) {
    // A container that is up is not a finished setup: cut off before its
    // gateway answered (the health step), it may never have. Retry reuses
    // the volume and runs the steps again (#90).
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
    // agent actually dies. Previously invisible: the chip stayed green
    // and only "last active" quietly stopped moving.
    log('reconcile.unhealthy', { agentId: agent.id });
  } else if (status.phase === 'error' && s === 'RUNNING') {
    store.setAgentState(agent.id, 'FAILED', `The runtime reported an error: ${status.message}`);
    log('reconcile.runtime_error', { agentId: agent.id, message: status.message });
  } else if (status.phase === 'error' && (s === 'REBUILDING' || (s === 'PROVISIONING' && !agent.pendingAction))) {
    // A setup or rebuild cut off with its container dead: left busy, it sat
    // there for good — every sweep judged nothing (audit #083).
    store.setAgentState(agent.id, 'FAILED', `${s === 'REBUILDING' ? 'The rebuild' : 'Setup'} was interrupted and its runtime reported an error (${status.message}) — tap Retry.`);
    log('reconcile.interrupted', { agentId: agent.id, was: s, message: status.message });
  }
  return 'judged';
}

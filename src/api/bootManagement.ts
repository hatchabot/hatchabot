import type { FastifyInstance } from 'fastify';
import type { Agent, Host } from '../domain/types.js';
import { APP_VERSION } from '../domain/appVersion.js';
import { opsToolsFingerprint } from '../ops/opsTools.js';
import { lookForManagersThatAskedWithNoDoor, refreshAfterDoorWait, refreshOpsAgentTools, toolsRestartOwed, type ManagerDoor } from '../orchestrator/ops/opsToolsRefresh.js';
import type { RuntimeProvider } from '../providers/provider.js';
import type { Store } from '../store/store.js';
import type { AppShutdown } from '../util/appShutdown.js';
import { keyedLock } from '../util/queues.js';
import { runStartPhases, type StartPhase, type StartPlan } from '../util/startPhases.js';
import type { RoutesHandle } from './routes.js';

export interface ManagerRefreshTiming { graceMs?: number; retryMs?: number; looks?: number; confirmMs?: number }

export function bootHandoffs() {
  // An agent reconcile marks running has what follows a start (HB-1756). One
  // it marks before the boot's resume pass begins (this boot reconcile,
  // before the routes exist) is kept here and handed to that pass, which
  // runs it once its own operations are settled; one after is handed on at
  // once. So each has it once (HB-1756 review 1 #2).
  const markedBeforePass: string[] = [];
  return {
    markedBeforePass,
    markedRunning: (id: string): void => { markedBeforePass.push(id); },
    settledWithoutMark: (_id: string): void => {},
  };
}

interface ManagementBoot {
  app: FastifyInstance;
  store: Store;
  routes: RoutesHandle;
  shutdown: AppShutdown;
  handoffs: ReturnType<typeof bootHandoffs>;
  localProvider?: RuntimeProvider;
  providerForHost: (host: Host) => RuntimeProvider | undefined;
  late?: ManagerRefreshTiming;
}

interface ManagerTurn {
  waitForOwnerStart(): Promise<void> | undefined;
  refresh(): Promise<void>;
}

export const managerRefreshPhases: StartPhase<ManagerTurn>[] = [
  { name: 'refresh-manager-tools', needs: ['door', 'afterStart', 'owner-start-settled'], run: turn => turn.refresh() },
  { name: 'owner-start-settled', needs: [], run: turn => turn.waitForOwnerStart() },
];

export function managementBootPhases(plan: StartPlan, inputsForBoot: () => ManagementBoot): StartPhase[] {
  // Every turn is built with these two ports, whether the door opened or is retrying.
  const inputs = plan.order([{ name: 'door', needs: [] }, { name: 'afterStart', needs: [] }]);
  const refreshOrder = plan.order(managerRefreshPhases, inputs.map(input => input.name));
  let toolsAtStart: string;
  let interruptedStarts: string[];
  let ownerHandoffs: ReadonlyMap<string, Promise<void>> | undefined;
  let settled!: () => void;
  const ownerStartsSettled = new Promise<void>(resolve => { settled = resolve; });
  type RefreshJobs = Array<{ agentId: string; restarted: Promise<boolean> }>;
  let toolsRefreshed!: (jobs?: RefreshJobs) => void;
  const toolsRefreshOver = new Promise<RefreshJobs | undefined>(resolve => { toolsRefreshed = resolve; });

  function resumeWithHandoffs() {
    const { routes, handoffs, store, shutdown, app } = inputsForBoot();
    toolsAtStart = opsToolsFingerprint();
    interruptedStarts = store.agentHolds('owner-start').map(hold => hold.agentId);
    void shutdown.run(() => routes.resumeOperations(handoffs.markedBeforePass.splice(0), (id) => toolsRestartOwed(store, id, toolsAtStart),
      (id) => toolsRefreshOver.then(jobs => jobs?.find(job => job.agentId === id)?.restarted ?? false), handoffs => { ownerHandoffs = handoffs; settled(); })).finally(settled)
      .catch((err) => app.log.error({ err: String(err) }, 'operations.resume_failed'));
    // The pass has read the marks kept, and which running agents it owes what
    // follows a start (its first, synchronous part): a mark from here on is
    // handed on instead.
    handoffs.markedRunning = (agentId) => routes.startHooksFor(agentId);
  }

  function openManagementDoor() {
    const { app, store, routes, shutdown, handoffs, localProvider, providerForHost, late = {} } = inputsForBoot();
    // Management agents reach their tools and their AI provider only through the
    // ops server; bring it up with the control plane whenever one exists.
    if (store.listOpsAgents().length) {
      // A manager asks for its list only when its gateway starts. Restart it
      // after the door opens so the new list is available on that first ask.
      const toolsTurns = keyedLock();
      let doorOpenedAt: string | undefined;
      const openedAt = () => routes.opsDoor.openedAt() ?? doorOpenedAt;
      const recovering = new Map<string, ManagerDoor>();
      const awaitingStart = new Map<string, () => Promise<boolean>>();
      const resumeDeferred = (id: string, marked: boolean) => {
        const resume = awaitingStart.get(id);
        if (!resume) {
          if (marked) routes.startHooksFor(id);
          return;
        }
        awaitingStart.delete(id);
        void resume().then(restarted => {
          if (marked && !restarted && !shutdown.stopping) routes.startHooksFor(id);
        }).catch(err => app.log.error({ agentId: id, err: String(err) }, 'ops.restart_for_tools_failed'));
      };
      handoffs.markedRunning = id => resumeDeferred(id, true);
      handoffs.settledWithoutMark = id => resumeDeferred(id, false);
      // Both the backoff and the opening supply the observed door for this turn.
      const refreshTools = (a: Agent, force: boolean, inputs: { door: ManagerDoor; afterStart: RoutesHandle['startHooksFor'] }, intent?: string) => {
        const selected = { hostId: a.hostId, runtimeRef: a.runtimeRef, since: new Date().toISOString() };
        const run = (): Promise<boolean> => shutdown.run(() => toolsTurns.run(a.id, async () => {
          let refreshed = false;
          async function refresh() {
            if (store.agentHold(a.id, 'owner-start') && (intent !== undefined || store.getAgent(a.id)?.state === 'STOPPED')) {
              // The opening supersedes a deferred closed-door turn. Settlement can also leave Docker stopped.
              awaitingStart.set(a.id, run);
              return;
            }
            awaitingStart.delete(a.id);
            if (force && closedHandled && interruptedStarts.includes(a.id)) {
              // A skipped closed-door restart leaves the owner's successful Start
              // to the boot pass. Give that start its handoff before stopping it.
              await ownerStartsSettled;
              await ownerHandoffs?.get(a.id);
            }
            const restart = () => refreshOpsAgentTools(store, providerForHost, a.id, toolsAtStart, {
              force, intent, selected, ...inputs, stopping: () => shutdown.stopping,
            });
            const retryBusy = force || (intent === undefined && interruptedStarts.includes(a.id));
            refreshed = retryBusy ? await refreshAfterDoorWait(a.id, shutdown, restart) : await restart();
            if (refreshed) app.log.info({ agentId: a.id, version: APP_VERSION, tools: toolsAtStart, ...(force ? { afterDoorWait: true } : {}) }, 'ops.restarted_for_tools');
          }
          await runStartPhases(refreshOrder, {
            refresh, waitForOwnerStart: () => store.agentHold(a.id, 'owner-start') ? ownerStartsSettled : undefined,
          }, () => shutdown.stopping);
          return refreshed;
        })).catch(err => {
          app.log.error({ agentId: a.id, err: String(err) }, 'ops.restart_for_tools_failed');
          return false;
        });
        return run();
      };
      const afterStart = (id: string) => routes.startHooksFor(id);
      let closedHandled = false;
      const whileClosed = () => {
        if (closedHandled) return;
        closedHandled = true;
        const jobs: RefreshJobs = [];
        try {
          if (!shutdown.stopping) for (const a of store.listOpsAgents()) {
            const intent = store.agentHold(a.id, 'ops-tools-restart');
            const door = { openedAt, listedBefore: store.agentHold(a.id, 'ops-tools-listed') ?? null };
            recovering.set(a.id, door);
            if (intent !== undefined) jobs.push({ agentId: a.id, restarted: refreshTools(a, false, { door, afterStart }, intent) });
          }
        } catch (err) {
          app.log.error({ err: String(err) }, 'ops.restart_for_tools_failed');
        } finally { toolsRefreshed(jobs); }
      };
      void routes.opsDoor.openWhenReadable(localProvider, { waiting: whileClosed })
        .then(at => {
          if (!at || shutdown.stopping) { toolsRefreshed(); return; }
          const opened = doorOpenedAt = routes.opsDoor.openedAt() ?? new Date().toISOString();
          const jobs = store.listOpsAgents().map(a => {
            const door = recovering.get(a.id) ?? { openedAt };
            return { agentId: a.id, door, restarted: refreshTools(a, at.waits > 0, { door, afterStart }) };
          });
          toolsRefreshed(jobs);
          recovering.clear();
          shutdown.later(() => lookForManagersThatAskedWithNoDoor({
            store, providerFor: providerForHost, toolsKey: toolsAtStart, shutdown, busy: routes.services.hibernation.deps.isBusy,
            afterRefresh: id => toolsTurns.run(id, async () => jobs.find(job => job.agentId === id)?.door.startedOpen === true),
            activity: a => routes.services.conversations.activityEvidence(a),
            log: (level, detail, event) => app.log[level](detail, event), retryMs: late.retryMs, looks: late.looks, confirmMs: late.confirmMs,
            afterStart: id => routes.startHooksFor(id),
          }, opened), late.graceMs ?? 300_000);
        })
        .catch(err => { app.log.error({ err: String(err) }, 'ops server failed to start'); whileClosed(); });
    } else toolsRefreshed();
  }

  return [
    { name: 'agent-handoffs', needs: ['first-reconcile', 'pending-secrets', 'base-build-claims', 'class-detaches-decided'], run: resumeWithHandoffs },
    { name: 'management-door', needs: ['listeners', 'agent-handoffs'], run: openManagementDoor },
  ];
}

import { envSettings } from '../../config/envCatalog.js';
import { servicePass, type AppShutdown } from '../../util/appShutdown.js';
import type { Agent } from '../../domain/types.js';
import { rebuildPolicy } from '../../domain/rebuildPolicy.js';
import type { RuntimeProvider } from '../../providers/provider.js';
import type { SecretStore } from '../../secrets/secretStore.js';
import type { Store } from '../../store/store.js';
import { listCrons } from '../schedules/crons.js';
import type { AgentBusy } from '../coordination/agentWork.js';
import type { AgentLifecycle } from './agentLifecycle.js';
import { hibernateSweep, wakeAgent, wakeSweep, type HibernateDeps } from './hibernate.js';
import { renderRefusalOf } from '../coordination/renderRefusals.js';

/**
 * The hibernation service (HB-1619): what hibernate.ts is handed (`deps`),
 * waking a sleeping agent for whoever wants it now and waiting for its
 * gateway (`ensureAwake`: a message, its console, an ask, a consult, a join),
 * and the two sweeps' timers (the idle sweep every five minutes, the
 * Telegram wake poll every twenty seconds; off under tests, as before).
 *
 * It was a deps object, a function and two intervals in `registerRoutes`
 * (src/api/routes.ts). The rule itself, and its Maps, stay in hibernate.ts;
 * this service keeps no state but its two timers, which `stop()` ends.
 * Busy is one answer for every notion of it (`agentBusy`, coordination/agentWork.ts).
 */
export interface Hibernation {
  /** What hibernate.ts's sleep, wake and sweeps are handed (the agent lifecycle's power reads it too). */
  deps: HibernateDeps;
  /** Wake a sleeping agent and wait for its gateway: the agent as it is then. Moved away or busy: left as it is. */
  ensureAwake(agent: Agent, why: string): Promise<Agent>;
  /** Ends the two sweeps' timers (shutdown). */
  stop(): void;
}

type Trace = (agentId?: string) => (event: string, detail: Record<string, unknown>) => void;

export interface HibernationDeps<Sessions> {
  shutdown?: AppShutdown;
  store: Store;
  secrets: SecretStore;
  providerFor: (hostId: string) => RuntimeProvider;
  trace: Trace;
  /** Is anything at work on the agent (coordination/agentWork.ts): it is neither put to sleep nor woken then. */
  agentBusy: AgentBusy;
  /** Brings what `agentBusy` reads up to date where that needs a look (the memory service's `history.settle`: a Recover context turn's process, HB-0887). */
  settle: (agentId: string) => Promise<void>;
  /** What follows a start or wake once its gateway answers (`clearPinsWhenUp`). Never rejects. */
  afterUp: (a: Agent) => Promise<void>;
  /** The agent settings service's memory limits: its budget told, its limits put on in its limits turn, as Start does. */
  tellMemoryBudget: (agentId: string) => Promise<unknown>;
  inLimitsTurn: NonNullable<HibernateDeps['inLimitsTurn']>;
  applyCurrentLimits: (agentId: string) => Promise<unknown>;
  /** The agent lifecycle's queue and rebuilds: a rebuild owed at the wake, and whether a required one is due. */
  kickRebuild: (agentId: string, opts?: { keepImage?: boolean }) => boolean;
  inFlight: AgentLifecycle['queue']['inFlight'];
  rebuildNeedOf: AgentLifecycle['rebuilds']['rebuildNeedOf'];
  /** Its conversations read fresh (the conversations service's), and the newest activity in them. */
  readSessions: (a: Agent) => Promise<Sessions | undefined>;
  newestActivity: (sessions: Sessions) => string | undefined;
  /** Telegram's getUpdates for the wake poll (a test's stand-in). */
  fetchImpl?: typeof fetch;
  warn: (detail: Record<string, unknown>, msg: string) => void;
  /** The two sweeps run (off under tests). */
  sweepsOn: boolean;
}

export function createHibernation<Sessions>(deps: HibernationDeps<Sessions>): Hibernation {
  const { store, providerFor, trace } = deps;
  const hibernateDeps: HibernateDeps = {
    store, secrets: deps.secrets, providerFor,
    // Up again: its budget too, as Start does (a cap changed while it slept).
    afterWake: (a) => { deps.afterUp(a); void deps.tellMemoryBudget(a.id).catch(() => undefined); },
    // Its limits in their turn, as Start puts them on (HB-0881).
    inLimitsTurn: deps.inLimitsTurn, applyCurrentLimits: (agentId) => deps.applyCurrentLimits(agentId),
    // A change was made while it slept. Refused at render time (a source with no
    // key, say) it stays down: it is a stopped agent then, with the reason on its
    // trail, or every message would ask for the same refused rebuild again. One
    // whose shared folder went (HB-2118) has no such change: under the `manual`
    // policy it is rebuilt on the image it runs, and refused it stays asleep; its
    // next wake finds the refusal and starts the container it has, as Start does.
    rebuildOnWake: (a, why) => {
      if (!deps.kickRebuild(a.id, { keepImage: !a.rebuildOnStart && rebuildPolicy() === 'manual' })) return;
      trace(a.id)('rebuild.on_wake', { why });
      void deps.inFlight(a.id)?.then(() => {
        const now = store.getAgent(a.id);
        // Not there to start: a change it lacks is owed, or its volume is gone (HB-1739).
        const cannotStart = !!now?.rebuildOnStart || store.agentHold(a.id, 'docker-elsewhere') !== undefined;
        const refused = now?.state === 'STOPPED' && now.hibernatedAt && cannotStart ? renderRefusalOf(a.id, { lasting: true }) : undefined;
        if (!refused) return;
        store.setHibernated(a.id, null);
        trace(a.id)('hibernate.wake_abandoned', { error: refused, attempts: 1 });
      }).catch(() => {});
    },
    // Read fresh, and a read that fails says so: the list's lastActiveFor
    // answers "nothing" then, and an agent mid-conversation slept (#99).
    lastActiveFor: async (a) => {
      const sessions = await deps.readSessions(a);
      if (!sessions) throw new Error('its conversations could not be read');
      return deps.newestActivity(sessions);
    },
    ownCrons: async (a) => (await listCrons(providerFor(a.hostId), a.runtimeRef!, a.slug)).map((c) => ({ enabled: c.enabled, system: c.system })),
    // Every notion of busy at once (coordination/agentWork.ts, HB-1622).
    isBusy: deps.agentBusy,
    settle: (id) => deps.settle(id),
    // Only when the machine rebuilds on its own: under "manual" it would never sleep.
    requiredRebuildDue: async (a) => rebuildPolicy() !== 'manual' && (await deps.rebuildNeedOf(a))?.need?.level === 'required',
    log: (id) => (event, detail) => trace(id)(event, detail ?? {}),
    fetchImpl: deps.fetchImpl,
  };

  /** Wake a sleeping agent and wait for its gateway (a message, a console, an ask). */
  const ensureAwake = async (agent: Agent, why: string): Promise<Agent> => {
    if (!agent.hibernatedAt || agent.state !== 'STOPPED') return agent;
    // Moved away or busy: not ours to start (two gateways on one bot token; a
    // start under a move). The caller's "not running" answer stands.
    if (agent.migratedTo || hibernateDeps.isBusy(agent.id)) return agent;
    const woken = await wakeAgent(hibernateDeps, agent, why);
    // A 2026.9 gateway takes 20–60 s to answer on a loaded box: the first console
    // open after a sleep timed out at 45 s (one agent, 2026-09-26).
    const waitMs = envSettings.wakeTimeoutMs.read();
    // This wake is the rebuild it was owed: done when that is, within the same wait.
    const rebuilding = woken.state !== 'RUNNING' ? deps.inFlight(agent.id) : undefined;
    if (rebuilding) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([rebuilding, new Promise<void>((r) => { timer = setTimeout(r, waitMs); timer.unref?.(); })]);
      if (timer) clearTimeout(timer);
      return store.getAgent(agent.id) ?? woken;
    }
    if (woken.state !== 'RUNNING') return woken;
    const provider = providerFor(woken.hostId);
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      const st = await provider.status(woken.runtimeRef!).catch(() => undefined);
      if (st?.phase === 'running' && st.healthy) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    return store.getAgent(woken.id) ?? woken;
  };

  // The idle sweep and the Telegram wake poll (hibernate.ts), as the routes started them.
  const timers: NodeJS.Timeout[] = [];
  if (deps.sweepsOn) {
    timers.push(setInterval(servicePass(deps.shutdown, () => hibernateSweep(hibernateDeps).catch((err) => deps.warn({ err: String(err) }, 'hibernate sweep failed'))),
      envSettings.hibernateSweepMs.read()).unref());
    timers.push(setInterval(servicePass(deps.shutdown, () => wakeSweep(hibernateDeps).catch((err) => deps.warn({ err: String(err) }, 'wake sweep failed'))),
      // Every 20 s: a getUpdates per sleeper is one cheap call, and the reply to
      // the first message after a sleep is the poll plus the gateway's start.
      envSettings.wakePollMs.read()).unref());
  }

  return {
    deps: hibernateDeps,
    ensureAwake,
    stop: () => { for (const t of timers.splice(0)) clearInterval(t); },
  };
}

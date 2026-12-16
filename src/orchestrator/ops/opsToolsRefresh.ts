import type { Agent, Host } from '../../domain/types.js';
import type { RuntimeProvider } from '../../providers/provider.js';
import type { Store } from '../../store/store.js';
import { AgentBusyError, busyDone, whileBusy } from '../coordination/busy.js';
import { runtimeRemadeSince } from '../coordination/operations.js';
import type { AppShutdown } from '../../util/appShutdown.js';

/** A restart owed only to the same manager container on the same machine. */
interface ToolsRestart { hostId: string; runtimeRef: string }
const HOLD = 'ops-tools-restart';
/**
 * When a manager's gateway last asked the door for its tool list (an ISO
 * time), kept across restarts (HB-1721); or, from the late look's restart of
 * it until it asks again, `restarted <ISO time of that restart>`, and
 * `unheard <the same time>` once the process that made the restart saw it
 * not ask while its door stayed open (`confirmUnheard`). An accepted rebuild
 * resets an existing note to the empty string until the replacement asks.
 */
const LISTED = 'ops-tools-listed';
const LATE_RESTART = 'restarted ';
const UNHEARD = 'unheard ';
/** Conversation activity this recent counts as work: the late look does not stop a manager mid-answer. */
const QUIET_MS = 5 * 60_000;
/** What the note of a manager's ask writes of the store: its hold, nothing read. */
export type NoteListedStore = Pick<Store, 'setAgentHold'>;
/** What the late look reads and writes of the store (HB-1721): the note's hold, read too. */
type LateLookStore = NoteListedStore & Pick<Store, 'agentHold' | 'getAgent' | 'getHost' | 'listOpsAgents' | 'activeOperationFor' | 'transact'
  | 'setAgentState' | 'setAppliedAppVersion' | 'clearAgentHold' | 'replaceAgentHold'>;

/**
 * The door answered a manager's `tools/list` (mgmtChat.ts `opsMcp`): written
 * down, so a later start can tell a manager whose gateway asked while no door
 * was up (`restartIfAskedWithNoDoor`), and one the door has heard since the
 * late look restarted it. A write the database refuses is let go: at worst
 * that start restarts the manager once, or warns of it.
 */
export function noteToolsListed(store: NoteListedStore, agentId: string, at = new Date()): void {
  try { store.setAgentHold(agentId, LISTED, at.toISOString()); } catch { /* at worst one restart, or one warning, more */ }
}

export interface ManagerDoor {
  openedAt(): string | undefined;
  startedOpen?: boolean;
  /** The last listing before this door could answer, or null if there was none. */
  listedBefore?: string | null;
}

function heardNewListing(store: Pick<Store, 'agentHold'>, id: string, door: ManagerDoor): boolean {
  if (door.listedBefore === undefined || !door.openedAt()) return false;
  const listed = store.agentHold(id, LISTED);
  return !!listed && listed !== door.listedBefore && /^\d{4}-/.test(listed);
}

interface RefreshRequest {
  force?: boolean;
  /** Closed-door recovery owns only the exact intent selected on disk. */
  intent?: string;
  /** Which runtime the boot selected, before any queue or reservation wait. */
  selected?: Pick<Agent, 'hostId' | 'runtimeRef'> & { since: string };
  /** Shared by recovery and opening for this manager during this boot only. */
  door?: ManagerDoor;
}

function matchesIntent(kept: string, agent: Agent): boolean {
  try {
    const owed = JSON.parse(kept) as ToolsRestart;
    return owed.hostId === agent.hostId && owed.runtimeRef === agent.runtimeRef;
  } catch { return false; }
}

type RefreshStore = Pick<Store, 'getAgent' | 'agentHold' | 'agentHolds' | 'appliedAppVersion' | 'listOperations'>;

function toolsRestartDecision(store: RefreshStore, a: Agent | undefined, kept: string | undefined, toolsKey: string, request: RefreshRequest) {
  if (request.intent !== undefined && kept !== request.intent) return 'leave';
  if (!a?.ops || !a.runtimeRef || a.hibernatedAt || a.migratedTo || !['RUNNING', 'STOPPED'].includes(a.state)) {
    return kept === undefined ? 'leave' : 'discard';
  }
  const { selected } = request;
  if (selected && (selected.hostId !== a.hostId || selected.runtimeRef !== a.runtimeRef)) return 'leave';
  const remade = selected && runtimeRemadeSince(store, a.id, selected.since);
  // A same-name rebuild near bind may still have missed the door. The open turn can judge its own listing.
  if (remade && !(request.force && request.door?.openedAt())) return 'leave';
  if (kept !== undefined) {
    if (!matchesIntent(kept, a)) return 'discard';
    // Older intents also have the hold row's timestamp. Rebuilds can reuse the same name.
    const hold = store.agentHolds(HOLD).find(h => h.agentId === a.id);
    return hold && !runtimeRemadeSince(store, a.id, hold.at) ? 'restart' : 'discard';
  }
  const stale = store.appliedAppVersion(a.id) !== toolsKey || (request.force && (remade || !request.door?.startedOpen));
  return a.state === 'RUNNING' && stale ? 'restart' : 'leave';
}

/** The boot pass leaves a manager to its refresh only while that restart is still owed. */
export function toolsRestartOwed(store: RefreshStore, agentId: string, toolsKey: string): boolean {
  const agent = store.getAgent(agentId);
  const decision = toolsRestartDecision(store, agent, store.agentHold(agentId, HOLD), toolsKey, {});
  return decision === 'restart' || (decision === 'discard' && toolsRestartDecision(store, agent, undefined, toolsKey, {}) === 'restart');
}

/**
 * Refresh the tool list a manager reads only when its gateway starts. Keep
 * the restart on disk before stopping it (HB-1478): after a process exits,
 * reconcile may correctly record STOPPED, but the next boot still owes a
 * start. An owner's Stop, a budget pause or a machine drain takes it over.
 * `force`: restart a running manager even when it has this tool list
 * already: its gateway may have asked for it while the door was closed (the
 * boot's door opened only once Docker answered, after Docker had started
 * the manager: HB-1718).
 * `afterStart`: what follows a start (the after-start's startHooksFor), once
 * the restart is recorded and the manager let go: its container is a new
 * start, as a Start's is (HB-1756). Never throws.
 */
export async function refreshOpsAgentTools(
  store: Store,
  providerFor: (host: Host) => RuntimeProvider | undefined,
  agentId: string,
  toolsKey: string,
  opts: RefreshRequest & { stopping?: () => boolean; afterStart: (agentId: string) => void },
): Promise<boolean> {
  const restarted = await whileBusy(agentId, 'ops-tools-restart', async () => {
    const agent = store.getAgent(agentId);
    let kept = store.agentHold(agentId, HOLD);
    if (opts.stopping?.()) return false;
    let decision = toolsRestartDecision(store, agent, kept, toolsKey, opts);
    if (decision === 'discard') {
      store.clearAgentHold(agentId, HOLD, kept);
      kept = undefined;
      decision = toolsRestartDecision(store, agent, kept, toolsKey, opts);
    }
    const recordNewListing = () => {
      if (kept !== undefined || !opts.force || !opts.door || !heardNewListing(store, agentId, opts.door)) return false;
      store.setAppliedAppVersion(agentId, toolsKey);
      opts.door.startedOpen = true;
      return true;
    };
    if (decision !== 'restart' || !agent?.runtimeRef || recordNewListing()) return false;
    if (store.activeOperationFor(agentId)) return false;
    const host = store.getHost(agent.hostId);
    const provider = host && providerFor(host);
    if (!provider) return false;
    const status = await provider.status(agent.runtimeRef);
    const now = store.getAgent(agentId);
    // Even a caller outside the lifecycle reservation cannot make this apply
    // an old intent to a replaced runtime or after a newer Stop took it over.
    if (!now || now.hostId !== agent.hostId || now.runtimeRef !== agent.runtimeRef || now.state !== agent.state
      || store.agentHold(agentId, HOLD) !== kept || opts.stopping?.()
      || toolsRestartDecision(store, now, kept, toolsKey, opts) !== 'restart' || recordNewListing()) return false;
    if (status.phase !== 'running' && !(kept && status.phase === 'stopped')) return false;
    if (!kept) {
      kept = JSON.stringify({ hostId: agent.hostId, runtimeRef: agent.runtimeRef } satisfies ToolsRestart);
      store.setAgentHold(agentId, HOLD, kept);
    }
    if (status.phase === 'running') await provider.stop(agent.runtimeRef);
    if (opts.door) opts.door.listedBefore = store.agentHold(agentId, LISTED) ?? null;
    let startedOpen = !opts.door || !!opts.door.openedAt();
    await provider.start(agent.runtimeRef);
    // If binding overlapped the start, only this gateway's fresh ask proves it received the list.
    if (!startedOpen && opts.door) startedOpen = heardNewListing(store, agentId, opts.door);
    if (opts.stopping?.()) startedOpen = false;
    // The applied marker and release of the intent commit together. A final
    // write failure leaves the restart owed and safely repeatable next boot.
    store.transact(() => {
      store.setAgentState(agentId, 'RUNNING');
      // A running container started against a closed door still owes its tools next boot.
      store.setAppliedAppVersion(agentId, startedOpen ? toolsKey : '');
      store.clearAgentHold(agentId, HOLD, kept);
    });
    if (opts.door) opts.door.startedOpen = startedOpen;
    return true;
  });
  if (restarted) opts.afterStart(agentId);
  return restarted;
}

/** A delayed door's forced refresh can meet the install the boot just resumed.
 * Wait for that reservation once. A stop cancels the wait, and a replacement
 * manager on a different container or host does not inherit the retry.
 */
export async function refreshAfterDoorWait(
  agentId: string, shutdown: Pick<AppShutdown, 'stopping' | 'onStop'>,
  restart: () => Promise<boolean>,
): Promise<boolean> {
  try { return await restart(); } catch (err) {
    if (!(err instanceof AgentBusyError)) throw err;
  }
  if (shutdown.stopping) return false;
  const stop = new AbortController();
  const forget = shutdown.onStop('manager tools wait', () => stop.abort());
  try { await busyDone(agentId, stop.signal); } finally { forget(); }
  if (shutdown.stopping) return false;
  return restart();
}

/** What the late look did with one manager (HB-1721). */
export type LateLook =
  /** `mark`: what the hold says until the door hears it ask, for its process to confirm (`confirmUnheard`). */
  | { outcome: 'restarted'; mark: string }
  | { outcome: 'left' }
  /** At work (coordination/agentWork.ts, or a conversation active lately): asked again later, a bounded number of times. */
  | { outcome: 'busy' }
  /** Restarted by this look before, at `restartedAt`, and confirmed unheard since: not restarted again. */
  | { outcome: 'unheard'; restartedAt: string };

/**
 * The late look at one manager, a while after the door opened
 * (HB-1721; src/index.ts): Docker may have started it with itself, before
 * this process opened the door (a reboot where Docker came up first), and it
 * asks for its tools only when its gateway starts. A running manager with no
 * owed restart is restarted only when its container started before the door
 * opened and it has not asked since that start; one that started at or after
 * the door asked the door this process serves, whatever its applied
 * fingerprint says (the boot's refresh is for that), and is left alone
 * (review 1 #1). Docker giving no start time, nothing is done. A manager the
 * door never saw ask (from before this record) is taken to have its tools,
 * as before, and its start written down as its ask.
 *
 * Never while it is at work: `busy` (coordination/agentWork.ts: a reservation, a consult
 * turn, a Recover context, the setup queue, a guests' web chat, an
 * operation), asked before the reservation is taken, which is itself part
 * of it; nor while its conversations were active in the last five minutes
 * or could not be read (`activity`, read now, as for an unattended rebuild:
 * its Telegram and console turns pass through none of `busy`'s parts). The
 * look says so, and its caller asks again later (review 1 #2, review 2 #2).
 * A stop of Hatchabot that came during the reads leaves it alone, checked
 * just before the restart is written down (review 2 #1).
 *
 * A manager the door never hears (a key it refuses, as after restoring a
 * database older than the manager's build; a doorman gone) never asks
 * either, and a restart does not change that. The restart is written down
 * before the stop, with the owed restart (HB-1478), as `restarted <time>`,
 * which its ask replaces; the process that made it confirms it a while
 * later, while its door is still open (`confirmUnheard`): `unheard <time>`.
 * Only a confirmed mark stops this rule until the door hears it ask
 * (review 1 #3). An unconfirmed one (that process stopped first, before the
 * restarted gateway could find a door) is read as not asked: restarted once
 * more (review 2 #1).
 */
export async function restartIfAskedWithNoDoor(
  store: LateLookStore,
  providerFor: (host: Host) => RuntimeProvider | undefined,
  agentId: string,
  toolsKey: string,
  look: {
    doorOpenedAt: string;
    busy?: (agentId: string) => boolean;
    activity?: (agent: Agent) => Promise<{ read: boolean; lastActiveAt?: string }>;
    stopping?: () => boolean;
    now?: () => Date;
  },
): Promise<LateLook> {
  if (look.busy?.(agentId)) return { outcome: 'busy' };
  try {
    return await whileBusy(agentId, 'ops-tools-restart', async (): Promise<LateLook> => {
      const agent = store.getAgent(agentId);
      // A running manager only, with no owed restart: an owed one is the boot refresh's, a stopped one its owner's.
      if (!agent?.ops || !agent.runtimeRef || agent.hibernatedAt || agent.migratedTo || agent.state !== 'RUNNING'
        || store.agentHold(agentId, HOLD) !== undefined) return { outcome: 'left' };
      if (store.activeOperationFor(agentId)) return { outcome: 'busy' };
      const host = store.getHost(agent.hostId);
      const provider = host && providerFor(host);
      if (!provider) return { outcome: 'left' };
      if ((await provider.status(agent.runtimeRef)).phase !== 'running') return { outcome: 'left' };
      const started = (await provider.info(agent.runtimeRef).catch(() => undefined))?.startedAt;
      if (!started || started >= look.doorOpenedAt) return { outcome: 'left' };
      const listed = store.agentHold(agentId, LISTED);
      if (listed === undefined) { noteToolsListed(store, agentId, new Date(started)); return { outcome: 'left' }; }
      if (listed.startsWith(UNHEARD)) return { outcome: 'unheard', restartedAt: listed.slice(UNHEARD.length) };
      if (!listed.startsWith(LATE_RESTART) && listed >= started) return { outcome: 'left' };
      if (look.activity) {
        const seen = await look.activity(agent).catch(() => ({ read: false, lastActiveAt: undefined }));
        if (!seen.read) return { outcome: 'busy' };
        const at = Date.parse(seen.lastActiveAt ?? '');
        if (at && (look.now?.() ?? new Date()).getTime() - at < QUIET_MS) return { outcome: 'busy' };
      }
      const now = store.getAgent(agentId);
      if (!now || now.hostId !== agent.hostId || now.runtimeRef !== agent.runtimeRef || now.state !== 'RUNNING'
        || store.agentHold(agentId, HOLD) !== undefined) return { outcome: 'left' };
      if (look.stopping?.()) return { outcome: 'left' };
      const kept = JSON.stringify({ hostId: agent.hostId, runtimeRef: agent.runtimeRef } satisfies ToolsRestart);
      const mark = `${LATE_RESTART}${(look.now?.() ?? new Date()).toISOString()}`;
      store.transact(() => {
        store.setAgentHold(agentId, HOLD, kept);
        store.setAgentHold(agentId, LISTED, mark);
      });
      await provider.stop(agent.runtimeRef);
      await provider.start(agent.runtimeRef);
      store.transact(() => {
        store.setAgentState(agentId, 'RUNNING');
        store.setAppliedAppVersion(agentId, toolsKey);
        store.clearAgentHold(agentId, HOLD, kept);
      });
      return { outcome: 'restarted', mark };
    });
  } catch (err) {
    // Taken meanwhile by another holder (a Stop, a rebuild): at work.
    if (err instanceof AgentBusyError) return { outcome: 'busy' };
    throw err;
  }
}

/**
 * The late look's restart (`mark`, `restarted <time>`) not heard since, the
 * process that made it still up with its door open: confirmed, `unheard
 * <time>`, only while the hold still says `mark` (an ask since replaced it).
 * True when it was.
 */
export function confirmUnheard(store: Pick<Store, 'replaceAgentHold'>, agentId: string, mark: string): boolean {
  if (!mark.startsWith(LATE_RESTART)) return false;
  try { return store.replaceAgentHold(agentId, LISTED, mark, `${UNHEARD}${mark.slice(LATE_RESTART.length)}`); } catch { return false; }
}

/** What the late look over every manager needs (src/index.ts). */
export interface LateLookDeps {
  store: LateLookStore;
  providerFor: (host: Host) => RuntimeProvider | undefined;
  toolsKey: string;
  /** True when this boot knows the manager started against the open door or received its tools. */
  afterRefresh?: (agentId: string) => Promise<boolean>;
  /** Is anything at work on the agent (coordination/agentWork.ts, the hibernation service's `isBusy`). */
  busy: (agentId: string) => boolean;
  /** Its conversations' newest activity, read now (conversations.ts `activityEvidence`); `read` false when it could not be. */
  activity: (agent: Agent) => Promise<{ read: boolean; lastActiveAt?: string }>;
  shutdown: Pick<AppShutdown, 'run' | 'later' | 'stopping'>;
  log: (level: 'info' | 'warn' | 'error', detail: Record<string, unknown>, event: string) => void;
  /** How long before a manager at work is looked at again (a minute), and how many looks in all (ten). */
  retryMs?: number;
  looks?: number;
  /** How long after its restart a manager not heard since is confirmed unheard (five minutes; its gateway takes under one to ask). */
  confirmMs?: number;
  /**
   * What follows a start (the after-start's startHooksFor), for a manager it
   * restarted, once the restart is recorded and the manager let go: its
   * container is a new start, as the start's refresh's is (HB-1756). Never
   * throws.
   */
  afterStart: (agentId: string) => void;
}

/**
 * The late look over every manager (`restartIfAskedWithNoDoor`), `doorOpenedAt`
 * the time the boot's door opened. One at work is looked at again a minute
 * later, up to ten looks in all, then left to the next start, said
 * (`ops.tools_restart_left`). One it restarts is confirmed unheard five
 * minutes later if the door has not heard it ask by then (`confirmUnheard`;
 * a stop ends that timer, as every `later`), and warned of then and at each
 * start after (`ops.tools_unheard`), pointing at its doorman and its key, not
 * restarted. One it restarts has what follows a start (`afterStart`). Never
 * rejects.
 */
export function lookForManagersThatAskedWithNoDoor(deps: LateLookDeps, doorOpenedAt: string): void {
  const looks = deps.looks ?? 10, retryMs = deps.retryMs ?? 60_000;
  const unheard = (agentId: string, restartedAt: string) => deps.log('warn', { agentId, restartedAt, why: 'Hatchabot restarted this manager for its tools then, and the door has not heard it ask since: its doorman cannot reach the door, or the door refuses its key (a database restored from a backup older than its last build holds an older key). Rebuild it from its page; check its doorman container.' }, 'ops.tools_unheard');
  const lookAt = (agentId: string, n: number): void => {
    const look = { doorOpenedAt, busy: deps.busy, activity: deps.activity, stopping: () => deps.shutdown.stopping };
    void deps.shutdown.run(async () => {
      if (await deps.afterRefresh?.(agentId) || deps.shutdown.stopping) return { outcome: 'left' } as const;
      return restartIfAskedWithNoDoor(deps.store, deps.providerFor, agentId, deps.toolsKey, look);
    })
      .then((r) => {
        if (r.outcome === 'restarted') {
          deps.afterStart(agentId);
          deps.log('info', { agentId, tools: deps.toolsKey, askedBeforeDoor: true }, 'ops.restarted_for_tools');
          deps.shutdown.later(() => { if (confirmUnheard(deps.store, agentId, r.mark)) unheard(agentId, r.mark.slice(LATE_RESTART.length)); }, deps.confirmMs ?? 300_000);
        } else if (r.outcome === 'unheard') unheard(agentId, r.restartedAt);
        else if (r.outcome === 'busy') {
          if (n < looks) deps.shutdown.later(() => lookAt(agentId, n + 1), retryMs);
          else deps.log('warn', { agentId, looks: n }, 'ops.tools_restart_left');
        }
      })
      .catch((err) => deps.log('error', { agentId, err: String(err) }, 'ops.restart_for_tools_failed'));
  };
  if (deps.shutdown.stopping) return;
  try { for (const a of deps.store.listOpsAgents()) lookAt(a.id, 1); }
  catch (err) { deps.log('error', { err: String(err) }, 'ops.restart_for_tools_failed'); }
}

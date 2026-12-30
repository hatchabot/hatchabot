import type { CoreFileTurns } from '../files/coreFileTurns.js';
import { boundedOperationOutcome } from '../../domain/consoleIdentityShape.js';
import { PendingClassDetachError } from '../coordination/classDetach.js';
import type { AppShutdown } from '../../util/appShutdown.js';
import type { ChannelProvisioner } from '../../channels/channel.js';
import type { Agent } from '../../domain/types.js';
import { containerIn, type RuntimeProvider, type RuntimeStatus } from '../../providers/provider.js';
import type { SecretStore } from '../../secrets/secretStore.js';
import type { AgentHoldKind, BudgetPauseRow, Store } from '../../store/store.js';
import type { InstallDeps } from '../apps/apps.js';
import { recoverAppOperation, resumeAppOperation } from '../apps/appOperations.js';
import { removeReposAgain } from '../apps/gitDataSources.js';
import { resumeArchive, type ArchiveDeps } from './archive.js';
import { recoverBackupRestore, resumeBackupRestore } from '../backups/backupFiles.js';
import { AgentBusyError, whileBusy, type Reservation } from '../coordination/busy.js';
import { agentWorkRefusal } from '../coordination/agentWork.js';
import { recoverMigrate, resumeMigrate, type MigrateDeps } from '../transfer/migrate.js';
import { recoverMoveHost, resumeMoveHost } from '../transfer/moveHost.js';
import { atPointForTests, BACKGROUND_KINDS, currentBootId, FILES_REPLACED_BY, handleFor, isFinished, markInterrupted, noteFilesReplacing, rethrowIfCrash, settleOwedStart, startOwedIn, stepReached, type OpKind, type Operation, type OperationRecorder, type StartAfter } from '../coordination/operations.js';
import { recoverOwedHookAttempts, waitForHealthy } from '../provisioning/readiness.js';
import { owesGatewayRenewal, settleGatewayReplacement } from '../provisioning/adoptedGateway.js';
import { deferBudgetRebuild, finishInterruptedRebuild, unidentifiedRebuild } from '../provisioning/rebuild.js';
import { reapplyCurrentSettings } from '../provisioning/runtimeSpec.js';
import { runProvisionSteps } from '../provisioning/setup.js';
import { defaultSleep, type JudgedImage, type ProvisionDeps } from '../provisioning/provisionDeps.js';
import { NO_OPS_DOOR } from '../../ops/opsServer.js';
import { applyReconcileRule } from './reconcile.js';
import { recoverSnapshotRestore, resumeSnapshotRestore } from '../files/snapshots.js';
import { resumeImport, resumeShareImport, startCutOffDownloads } from '../transfer/transfer.js';
import { recoverAdoptWorkspace, resumeAdoptWorkspace } from '../transfer/adopt.js';
import { stopAndConfirm, UnconfirmedStop } from '../coordination/quiesce.js';
import { underWay } from '../../util/queues.js';
import { machineTz, monthKey, pausedOverRebuild, resumeStillAuthorized } from '../usage/budgets.js';

/**
 * After a restart: settle every operation the last process left running
 * (docs/operations-and-one-interface-design.md, "After a restart"). Runs at
 * boot after the first reconcile (index.ts), in the background. Each kind's
 * rule lives beside its code: resumeMoveHost, resumeMigrate, resumeImport.
 * The owner's choices on a held operation come through recoverOperation
 * (POST /v1/operations/:id/recover).
 */
export interface ResumeContext {
  withCoreFilesTurn?: CoreFileTurns['withCoreFilesTurn'];
  store: Store;
  /** Who records the operations being settled: the one the process begins them with (their rows, and its journal). */
  operations: OperationRecorder;
  resumeBaseBuild?: (op: Operation) => Promise<void>;
  secrets: SecretStore;
  channel: ChannelProvisioner;
  embedder?: ProvisionDeps['embedder'];
  /** The management agents' door, for a management agent's build settled here: a setup, a rebuild, a restore's reapply (ProvisionDeps.opsDoor). */
  opsDoor: ProvisionDeps['opsDoor'];
  /** How a resumed move calls the other server (migrate's peerFetch). */
  peerFetch?: MigrateDeps['peerFetch'];
  providerForHost: (hostId: string) => RuntimeProvider | undefined;
  /** The agent's timeline + journal writer (the trace every service is handed). */
  logFor?: (agentId: string | null) => (event: string, detail: Record<string, unknown>) => void;
  sleep?: (ms: number) => Promise<void>;
  /** Does this machine answer? (moveHost's machineAnswers by default.) */
  answers?: (p: RuntimeProvider) => Promise<boolean>;
  /**
   * Put a rebuild queued before the restart back in the queue (the rebuild
   * queue's kickRebuild, with the agent as it was asked for). False: it may
   * not run now (another rebuild already under way, an operation on disk).
   */
  requeueRebuild?: (op: Operation) => boolean;
  /**
   * The recovery a source switch chained after its rebuild (the memory
   * service's history.afterRebuild), for one this pass finishes itself: run
   * once `done` settles, if the rebuild put it on its new source.
   */
  recoverAfterRebuild?: (agentId: string, done: Promise<unknown>, opId?: string) => void;
  /** How to reach an agent's apps (the apps service's appDeps); undefined when it has no runtime. */
  appDeps?: (agentId: string) => InstallDeps | undefined;
  /** Tell an owner on their chat app (tellOwner, src/channels/notify.ts), for what a restart settles with nobody watching. */
  tellOwner?: (ownerId: string, agentId: string, text: string) => Promise<boolean>;
  /** What a Start runs once it is up (the after-start's startHooksFor), for an agent a recovery started. */
  afterStart: (agentId: string) => void;
  /**
   * Start a stopped agent as the Start button does (power.ts startStopped:
   * the rebuild it is owed, its limits, its sleep mark), for a choice or a
   * restart rule that ends with a start (StartAfter: an adopt's). Run once it
   * has let go of the agent's busy flag. `ownerAsked`: the owner's own choice
   * (true), or a start a restart left (false), which is not rebuilt only
   * because its peers changed: power.ts keeps that for the owner's own Start.
   */
  startStopped?: (agentId: string, opts: { ownerAsked: boolean; stillOwed?: () => boolean }) => Promise<{ ok: boolean; rebuilding?: boolean; error?: string; notOwed?: true; leftOwed?: true }>;
  /** A rebuild of the agent under way or queued (the rebuild queue's isInFlight): it starts the agent. */
  isInFlight?: (agentId: string) => boolean;
  /** An archive's Discord and Slack bots, parked as it finishes (the channels service's parkArchivedChannels). */
  parkOtherChannels?: ArchiveDeps['parkOtherChannels'];
}

/**
 * The long operations' context as the process builds it, and what is done
 * with it: the boot's pass, the owner's choice on a held operation and the
 * ten-minute retry of the held ones' questions. Its rules: a rebuild a
 * restart put back in the queue is followed by the recovery its source
 * switch chained (HB-0832), while the agent is on that source; a host that
 * is gone has no provider; an agent's apps are reached only while it has a
 * runtime; and a start for an agent that is gone is refused ('Not found').
 * It was `opsCtx`, an object of `registerRoutes`, until HB-1619; the agent
 * lifecycle, built before it, reaches `recover` through its named port.
 */
export interface OperationsResume {
  /** At boot, after the first reconcile: settle what the last process left running (startResumeOperations). */
  start(): ResumingOperations;
  /** The owner's choice on a held operation (recoverOperation). */
  recover(opId: string, action: string): Promise<Operation>;
  /** Ask again, every 10 minutes, the questions a held operation is waiting on (startOperationRetryLoop). */
  retryLoop(intervalMs?: number, shutdown?: AppShutdown): NodeJS.Timeout;
}

export interface OperationsResumeDeps extends Pick<ResumeContext, 'store' | 'operations' | 'opsDoor' | 'secrets' | 'channel' | 'embedder' | 'peerFetch' | 'tellOwner' | 'isInFlight' | 'parkOtherChannels' | 'resumeBaseBuild'> {
  withCoreFilesTurn: CoreFileTurns['withCoreFilesTurn'];
  /** The runtime provider of a host (this machine, or a runner). Throws on an unknown host. */
  providerFor: (hostId: string) => RuntimeProvider;
  /** A line to the log AND to the agent's timeline. */
  trace: (agentId?: string) => (event: string, detail: Record<string, unknown>) => void;
  /** A rebuild through the queue (the setup and rebuild queue's kickRebuild). */
  kickRebuild: (agentId: string, opts: { checkpoint?: boolean; recoverOn?: string; judgedImage?: JudgedImage; keepImage?: boolean; resume?: { opId: string; was: Agent } }) => boolean;
  /** The recovery a source switch chains after its rebuild (the memory service's history.afterRebuild). */
  afterRebuild: (agentId: string, done?: Promise<unknown>, opId?: string) => void;
  /** How to reach a running agent's apps (the apps service's appDeps). */
  appDepsOf: (a: Agent) => InstallDeps;
  /** What a Start runs once it is up (the after-start's startHooksFor). */
  afterStart: (agentId: string) => void;
  /** Start a stopped agent as the Start button does (the lifecycle's power.startStopped). */
  startStopped: (a: Agent, opts: { ownerAsked: boolean; stillOwed?: () => boolean }) => ReturnType<NonNullable<ResumeContext['startStopped']>>;
}

export function createOperationsResume(deps: OperationsResumeDeps): OperationsResume {
  const { store, providerFor, trace, kickRebuild } = deps;
  const ctx: ResumeContext = {
    store, withCoreFilesTurn: deps.withCoreFilesTurn, operations: deps.operations, resumeBaseBuild: deps.resumeBaseBuild, secrets: deps.secrets, channel: deps.channel, embedder: deps.embedder, opsDoor: deps.opsDoor, peerFetch: deps.peerFetch,
    providerForHost: (hostId) => { try { return providerFor(hostId); } catch { return undefined; } },
    logFor: (agentId) => trace(agentId ?? undefined),
    // A rebuild queued before the restart takes its place in the queue again.
    requeueRebuild: (op) => {
      const p = op.params as { checkpoint?: boolean; was?: Partial<Agent>; recoverOn?: string; judgedImage?: JudgedImage; keepImage?: boolean };
      // The image a source switch's check judged it on, judged on it again at its render (HB-1763).
      const judgedImage = p.judgedImage && typeof p.judgedImage === 'object' ? { judgedImage: p.judgedImage } : {};
      const kicked = kickRebuild(op.agentId!, { checkpoint: p.checkpoint === true, ...(p.recoverOn ? { recoverOn: p.recoverOn } : {}), ...judgedImage, ...(p.keepImage ? { keepImage: true } : {}), resume: { opId: op.id, was: (p.was ?? {}) as Agent } });
      // The recovery a source switch chained after it (HB-0832): chained again, while the agent is
      // on the source it was asked for (switched again since, that switch says what follows).
      if (kicked && p.recoverOn && store.getAgent(op.agentId!)?.aiProfileId === p.recoverOn) deps.afterRebuild(op.agentId!);
      return kicked;
    },
    // The same for a rebuild the pass finishes itself (HB-1445).
    recoverAfterRebuild: (...args) => deps.afterRebuild(...args),
    appDeps: (agentId) => { const a = store.getAgent(agentId); return a?.runtimeRef ? deps.appDepsOf(a) : undefined; },
    tellOwner: deps.tellOwner,
    afterStart: deps.afterStart,
    // An adopt's starts are the Start button's (HB-0980 review): the owner's own
    // choice as the owner asked, one a restart left as the machine's own.
    startStopped: (agentId, opts) => {
      const a = store.getAgent(agentId);
      return a ? deps.startStopped(a, opts) : Promise.resolve({ ok: false, error: 'Not found' });
    },
    isInFlight: deps.isInFlight,
    parkOtherChannels: deps.parkOtherChannels,
  };
  return {
    start: () => startResumeOperations(ctx),
    recover: (opId, action) => recoverOperation(ctx, opId, action),
    retryLoop: (intervalMs, shutdown) => startOperationRetryLoop(ctx, intervalMs, shutdown),
  };
}

export class RecoverError extends Error {
  constructor(readonly userMessage: string, readonly status = 409) {
    super(userMessage);
    this.name = 'RecoverError';
  }
}

/** Kinds whose held choices are their own (the rest offer only "Try again": their restart rule, run again). */
const CHOICES = new Set(['move-host', 'migrate', 'restore-backup', 'restore-snapshot', 'app-install', 'app-update', 'app-rollback', 'adopt-workspace']);
/** Kinds that handle "Try again" themselves. */
const OWN_RETRY = new Set(['move-host', 'migrate']);

function depsFor(ctx: ResumeContext, op: Operation): MigrateDeps | undefined {
  const agent = op.agentId ? ctx.store.getAgent(op.agentId) : undefined;
  const provider = agent ? ctx.providerForHost(agent.hostId) : undefined;
  if (!provider) return undefined;
  return {
    // The process's door: a restore's reapply builds a management agent (a move, an import or an adopt refuses one first).
    store: ctx.store, operations: ctx.operations, secrets: ctx.secrets, provider, channel: ctx.channel, embedder: ctx.embedder, opsDoor: ctx.opsDoor,
    log: ctx.logFor?.(op.agentId), ...(ctx.sleep ? { sleep: ctx.sleep } : {}),
    ...(ctx.peerFetch ? { peerFetch: ctx.peerFetch } : {}),
    // A move to another Hatchabot undone, its agent started here again: what follows a start (HB-1756).
    afterStart: ctx.afterStart,
  };
}

/** What a kind's choice or restart rule leaves for after it lets go of the agent: a Start (StartAfter). */
type ChoiceThen = StartAfter | void;

/** What an owed start's record says once it has run (after the operation's own outcome). */
const STARTED_WORDS = 'It was started again, as Start starts it.';
const REBUILT_WORDS = 'Its start is the rebuild it was owed.';
const notStartedWords = (why: string) => `It could not be started (${why}), so it is stopped: start it once that is put right.`;

/**
 * The Start an operation owes (StartAfter), run once the agent's busy flag is
 * let go, and what came of it put on the record (settleOwedStart); the words
 * for the owner when it could not start. A death before it or during it
 * leaves it owed, for the next boot (startsStillOwed). One no longer owed
 * when it comes to it is not run.
 */
async function startAsStartDoes(ctx: ResumeContext, opId: string, agentId: string, ownerAsked: boolean, then?: StartAfter): Promise<string | undefined> {
  atPointForTests(ctx.store.getOperation(opId), '#start-owed');
  // Its owner's Start or Stop, or a budget's pause, took it over meanwhile (settleStartsOwedOn).
  const stillOwed = (): boolean => { const now = ctx.store.getOperation(opId); return !!now && startOwedIn(now) !== undefined; };
  if (!stillOwed()) return undefined;
  // Judged again by the start itself, once its checks are done and under its lock (HB-1252).
  const r: { ok: boolean; rebuilding?: boolean; error?: string; notOwed?: true; leftOwed?: true } = ctx.startStopped
    ? await ctx.startStopped(agentId, { ownerAsked, stillOwed }).catch((err: unknown) => { rethrowIfCrash(err); return { ok: false, error: boundedOperationOutcome(String((err as Error)?.message ?? err), 200) }; })
    : { ok: false, error: 'nothing here can start it' };
  // Taken over while it was being checked: whoever took it over wrote its words.
  // Or the process stopped while it waited for another holder: still owed, for the next boot.
  if (r.notOwed || r.leftOwed) return undefined;
  if (r.ok) { settleOwedStart(ctx.store, opId, r.rebuilding ? REBUILT_WORDS : STARTED_WORDS); return undefined; }
  const why = boundedOperationOutcome(String(r.error ?? 'no reason given'), 300);
  ctx.logFor?.(agentId)('op.start_failed', { error: why, errorMasked: true });
  settleOwedStart(ctx.store, opId, notStartedWords(why));
  return then ? then.startAfter.notStarted(why) : why;
}

/**
 * The starts operations finished before this boot still owe (HB-0980): the
 * process ended after one was finished and before its Start had run, or
 * during it. Each is started once, as Start starts it. One whose agent is
 * gone, or not stopped (running already, rebuilding, archived), is owed
 * nothing any more, nor one its owner started or stopped since, or a budget
 * paused (settleStartsOwedOn). One owed in this boot is its own caller's to run.
 */
async function startsStillOwed(ctx: ResumeContext): Promise<void> {
  const owed = ctx.store.operationsOwingStart().filter((op) => isFinished(op) && startOwedIn(op) !== currentBootId());
  await Promise.allSettled(owed.map(async (op) => {
    const a = op.agentId ? ctx.store.getAgent(op.agentId) : undefined;
    if (!a || a.state !== 'STOPPED') { settleOwedStart(ctx.store, op.id); return; }
    await startAsStartDoes(ctx, op.id, a.id, false);
  }));
}

type ResumeRule = (ctx: ResumeContext, op: Operation, action?: string, askAttempts?: number, held?: Reservation) => ChoiceThen | Promise<ChoiceThen>;

const resumeApp: ResumeRule = (ctx, op, action) => {
  const install = op.agentId ? ctx.appDeps?.(op.agentId) : undefined;
  if (!install) throw new Error('its agent cannot be reached to compare its app with the record');
  const adeps = { store: ctx.store, secrets: ctx.secrets, operations: ctx.operations, install };
  return action ? recoverAppOperation(adeps, op.id, action) : resumeAppOperation(adeps, op.id);
};

const resumeBuild: ResumeRule = (ctx, op, _action, _attempts, held) => resumeBackground(ctx, op, held);

const operationRules = {
  'move-host'(ctx, op, action) {
    const log = ctx.logFor?.(op.agentId);
    const deps = {
      // A move never takes the management agent (transferRoutes.ts refuses it): no door.
      store: ctx.store, operations: ctx.operations, opsDoor: NO_OPS_DOOR, secrets: ctx.secrets, channel: ctx.channel, embedder: ctx.embedder,
      providerForHost: ctx.providerForHost, answers: ctx.answers, log, ...(ctx.sleep ? { sleep: ctx.sleep } : {}),
      // The owner's own choice has them on the page: only what a restart settles is told.
      ...(!action && ctx.tellOwner ? { tell: ctx.tellOwner } : {}),
      // Finished there or undone here, running: what follows a start (HB-1756).
      afterStart: ctx.afterStart,
    };
    return action ? recoverMoveHost(deps, op.id, action) : resumeMoveHost(deps, op.id);
  },
  migrate(ctx, op, action, askAttempts) {
    const deps = depsFor(ctx, op);
    if (!deps) throw new Error('the machine it is on is not known here any more');
    return action ? recoverMigrate(deps, op.id, action) : resumeMigrate(deps, op.id, askAttempts);
  },
  import(ctx, op) {
    if (typeof op.params.shareId === 'string') return resumeShareImport(ctx, handleFor(ctx.operations, op.id));
    const deps = depsFor(ctx, op);
    if (!deps) throw new Error('the machine it was being imported onto is not known here any more');
    return resumeImport(deps, op.id);
  },
  'restore-backup'(ctx, op, action) {
    const log = ctx.logFor?.(op.agentId);
    const deps = depsFor(ctx, op);
    if (!deps) throw new Error('the machine it is on is not known here any more');
    const rdeps = {
      store: ctx.store, operations: ctx.operations, provider: deps.provider, log, reapply: () => reapplyCurrentSettings(deps, op.agentId!), afterStart: ctx.afterStart,
      removeReposAgain: (ref: string, copiedAt: number) => removeReposAgain(deps, op.agentId!, ref, copiedAt, log),
    };
    return action ? recoverBackupRestore(rdeps, op.id, action) : resumeBackupRestore(rdeps, op.id);
  },
  'restore-snapshot'(ctx, op, action) {
    const log = ctx.logFor?.(op.agentId);
    const deps = depsFor(ctx, op);
    if (!deps) throw new Error('the machine it is on is not known here any more');
    const sdeps = { store: ctx.store, operations: ctx.operations, provider: deps.provider, log };
    const restore = () => action ? recoverSnapshotRestore(sdeps, op.id, action) : resumeSnapshotRestore(sdeps, op.id);
    return ctx.withCoreFilesTurn && op.agentId ? ctx.withCoreFilesTurn(op.agentId, restore) : restore();
  },
  'adopt-workspace'(ctx, op, action) {
    const log = ctx.logFor?.(op.agentId);
    const deps = depsFor(ctx, op);
    if (!deps) throw new Error('the machine it is on is not known here any more');
    // Its starts are a Start's (StartAfter), run by recoverOperation or resumeOne once the busy flag is let go;
    // its record put right over a container still running has what follows a start (afterStart, HB-1756).
    const adeps = { store: ctx.store, operations: ctx.operations, provider: deps.provider, log, afterStart: ctx.afterStart };
    return action ? recoverAdoptWorkspace(adeps, op.id, action) : resumeAdoptWorkspace(adeps, op.id);
  },
  archive(ctx, op) {
    const log = ctx.logFor?.(op.agentId);
    const deps = depsFor(ctx, op);
    if (!deps) throw new Error('the machine it is on is not known here any more');
    return resumeArchive({
      store: ctx.store, operations: ctx.operations, secrets: ctx.secrets, provider: deps.provider, channel: ctx.channel as never, log: log ?? (() => {}),
      parkOtherChannels: ctx.parkOtherChannels, afterStart: ctx.afterStart,
    }, op.id);
  },
  'install-image'(ctx, op) {
    handleFor(ctx.operations, op.id).fail('The image copy was interrupted by a restart — install it again.', {
      actions: [{ action: 'install-again', label: 'Install again' }], recommended: 'install-again',
    });
  },
  'backup-run'(ctx, op) {
    handleFor(ctx.operations, op.id).fail("The backup run was interrupted by a restart, so the set it was writing is incomplete — run Back up now again, or wait for tonight's run.");
  },
  'restore-drill'(ctx, op) {
    // Nothing live was touched; its throwaway volume goes at the next drill's start.
    handleFor(ctx.operations, op.id).fail('The restore drill was interrupted by a restart, so it proved nothing — run a drill again (Settings → Backups).');
  },
  'app-install': resumeApp,
  'app-update': resumeApp,
  'app-rollback': resumeApp,
  rebuild: resumeBuild,
  provision: resumeBuild,
  // The image service claims the row before this pass and compares the candidate
  // with the actual default tag. It also owns any build process left running.
  'base-build'(ctx, op) {
    if (!ctx.resumeBaseBuild) throw new Error('The image service is unavailable');
    return ctx.resumeBaseBuild(op);
  },
  // Unarchive now begins a provision operation. A standalone row has no build to finish.
  unarchive(ctx, op) {
    handleFor(ctx.operations, op.id).fail('Restore from the archive was interrupted. Check the agent and retry its setup.');
  },
} satisfies Record<OpKind, ResumeRule>;

type OwnerStarts = { settleOwnerStarts(): Promise<string[]> };
type HoldRule =
  | { resume: string | typeof startCutOffDownloads | typeof recoverOwedHookAttempts | ((deps: OwnerStarts) => Promise<string[]>) }
  | { beforeOperations: string; error: string }
  | { leave: string };

/** Recovery owned by the boot pass, or by the feature named here. A kept
 * fact or guard has no work to dispatch at boot. The three synchronous
 * sweeps before operations run in declaration order, after owner-start. */
export const RECOVERY_AT_START = {
  operations: operationRules,
  holds: {
    'owner-start': { resume: (deps: OwnerStarts) => deps.settleOwnerStarts() },
    'budget-pause': { beforeOperations: 'recordCutOffPauses', error: 'cut-off budget pauses could not be recorded' },
    'pending-joins': { beforeOperations: 'resumePendingJoins', error: 'pending joins could not be taken up' },
    'first-contact': { beforeOperations: 'resumeContacts', error: 'first-contact watches could not be taken up' },
    'download-stop': { resume: startCutOffDownloads },
    'app-stop': { leave: 'A new submission reads the last App cancellation before fetching its source, and a restored backup the App it stopped.' },
    'model-apply': { resume: 'resumeSettings' },
    'docs-sync': { resume: 'resumeDocs' },
    'knock-door': { resume: 'resumeKnockDoors' },
    'bot-handover': { resume: 'handoversCutOff' },
    'docker-elsewhere': { leave: 'The first reconcile already tested the volume on its own machine. Keep the hold until it returns.' },
    'class-limits': { leave: 'The settings factory schedules the surviving container’s limits after account cleanup. Its retry drains them after settings resume.' },
    'class-detach': { leave: 'The settings factory already ran decideDetach. The settings pass applies the resulting limits.' },
    'ops-tools-restart': { leave: 'The manager tools refresh consumes this intent after owner Starts settle, including through whileClosed when the management door is still closed.' },
    'ops-tools-listed': { leave: 'The manager tools refresh compares its saved list with the door now open.' },
    'embed-reindex': { leave: 'The build or its interrupted finish reindexes once the new engine is up.' },
    'skip-pool': { leave: 'Setup and Retry respect the owner’s refusal of a pooled bot.' },
    'judged-image': { leave: 'The next rebuild checks its image against the current model.' },
    'model-waits-image': { leave: 'The model must wait for the rebuild that installs a compatible image.' },
    'setup-purged': { leave: 'The initial reconcile (sweepDockerHolds) clears this mark when the volume exists again and the agent is free. With its volume still absent, setup may create it again.' },
    'owed-hook-attempt': { resume: recoverOwedHookAttempts },
    'capability-alerts': { leave: 'Keep confirmed missing features until the next successful capability check.' },
    'pending-image': { leave: 'A guard counted only while the import or move that wrote it is its agent\'s and has not ended (followersOf, tagPublish.ts): one left after that ends does nothing, under a later one too.' },
    'not-answering': { leave: 'The next sweep counts on from it, or clears it once the gateway answers (HB-2147).' },
    'instruction-alert': { leave: 'The next usage pass compares its reading of the instruction files with what the trail last said, and says a change once (HB-0518).' },
    'folders-at-build': { leave: 'What the container was made with, until the next one is made (HB-2118).' },
    'copy-without-bot': { leave: 'A fact Archive and Delete read: the copies made since the agent last ran left its Telegram bot here (HB-2132).' },
    'google-to-attach': { leave: 'A fact its AGENTS.md and its view read: the Google accounts its copy came with that its owner has not attached here yet (HB-2135).' },
  } as const satisfies Record<AgentHoldKind, HoldRule>,
} as const;

/**
 * `held`: the caller's own reservation of the agent (the owner's choice runs
 * under it), which a setup's or rebuild's restart rule goes on under
 * (`reuse`) rather than take the agent again.
 */
async function runKind(ctx: ResumeContext, op: Operation, action: string | undefined, askAttempts?: number, held?: Reservation): Promise<ChoiceThen> {
  // Started again: a snapshot by hand reading its files meanwhile is not
  // kept, as when it first began. A rebuild or setup counts where it runs
  // its steps again, or at its start once queued again (resumeBackground).
  if (op.agentId && FILES_REPLACED_BY.has(op.kind) && !BACKGROUND_KINDS.includes(op.kind)) noteFilesReplacing(op.agentId);
  const rules = RECOVERY_AT_START.operations;
  if (!Object.hasOwn(rules, op.kind)) {
    // Only a row written by a newer release can have a kind outside this release's table.
    handleFor(ctx.operations, op.id).fail('Interrupted by a restart.');
    return;
  }
  const rule: ResumeRule = rules[op.kind as OpKind];
  return rule(ctx, op, action, askAttempts, held);
}

/**
 * A rebuild or a setup after a restart (the design's provision / rebuild
 * row): reconcile's rules, applied on purpose, the outcome on the record. A
 * rebuild still waiting its turn — or cut off before it touched the container
 * (its snapshot, its checkpoint turn) — is queued again. A gateway that does
 * not answer is waited for as after its start, and stopped if it stays away.
 * A machine that does not answer leaves it interrupted, asked again by the
 * 10-minute pass.
 */
async function resumeBackground(ctx: ResumeContext, op: Operation, held?: Reservation): Promise<void> {
  const h = handleFor(ctx.operations, op.id);
  const agent = op.agentId ? ctx.store.getAgent(op.agentId) : undefined;
  const what = op.kind === 'rebuild' ? 'rebuild' : 'setup';
  if (op.kind === 'rebuild' && op.step === 'rebuilt' && typeof op.params.rebuildOutcome === 'string') {
    if (op.status !== 'succeeded') h.done(op.params.rebuildOutcome);
    if (op.params.recoverOn && !op.params.contextTaken && agent?.state === 'RUNNING'
        && agent.aiProfileId === op.params.recoverOn && agent.appliedProfileId === op.params.recoverOn) {
      ctx.recoverAfterRebuild?.(agent.id, Promise.resolve(), op.id);
    } else if (op.params.contextPending) h.step('rebuilt', { contextPending: false });
    return;
  }
  if (!agent || agent.state === 'DELETED' || agent.state === 'ARCHIVED') {
    h.rolledBack(`Not finished: the agent was ${agent?.state === 'ARCHIVED' ? 'archived' : 'deleted'} meanwhile.`);
    return;
  }
  const requeue = (why: string) => {
    if (op.kind === 'rebuild' && ctx.requeueRebuild?.(op)) return true;
    h.rolledBack(`Not rebuilt: it ${why} when Hatchabot restarted, and could not be queued again now (another rebuild, or an operation, is under way). Rebuild it again.`);
    return false;
  };
  if (op.status === 'queued') { requeue('was waiting its turn'); return; }
  if (op.kind === 'rebuild' && (agent.state === 'RUNNING' || agent.state === 'STOPPED')) {
    // Cut off before the REBUILDING flip: the container was never touched.
    requeue('had not touched its container yet');
    return;
  }
  const busyState = op.kind === 'rebuild' ? 'REBUILDING' : 'PROVISIONING';
  if (agent.state !== busyState) {
    if (agent.state === 'RUNNING') h.done(`The ${what} had finished before the restart.`);
    else h.fail(agent.stateReason ?? `The ${what} was interrupted by a restart.`);
    return;
  }
  const provider = ctx.providerForHost(agent.hostId);
  if (!provider) throw new Error('the machine it is on is not known here any more');
  // Boot and retry may both be waiting for this reply. Discard a late
  // observation, including an error, if another pass owns or finished the build.
  const stillRecovering = () => {
    const current = ctx.store.getAgent(agent.id);
    return (held?.held || !agentWorkRefusal(agent.id)) && ctx.store.getOperation(op.id)?.status === op.status
      && current?.state === busyState && current.hostId === agent.hostId && current.runtimeRef === agent.runtimeRef;
  };
  if (op.kind === 'rebuild' && owesGatewayRenewal(agent)) {
    const retryReason = await whileBusy(agent.id, 'rebuild', () => settleGatewayReplacement(ctx.store, provider, agent, true), { reuse: held });
    if (!stillRecovering()) return;
    if (retryReason) {
      unidentifiedRebuild(ctx.store, agent.id, h, retryReason);
      return;
    }
  }
  let status: RuntimeStatus | undefined;
  try { status = agent.runtimeRef ? await provider.status(agent.runtimeRef, op.kind === 'rebuild') : undefined; } catch (err) {
    rethrowIfCrash(err);
    if (stillRecovering()) throw err;
    return;
  }
  if (!stillRecovering()) return;
  /** The container this rebuild made, or the one it was to replace. A setup has only its own. */
  const known = (s: RuntimeStatus | undefined): boolean => {
    if (op.kind !== 'rebuild' || !s || s.phase === 'unknown' || s.phase === 'absent') return true;
    const replacement = !!s.instanceRef && !!op.params.buildRevision && s.buildRevision === op.params.buildRevision
      && s.instanceRef === op.params.replacementRef;
    const predecessor = !!s.instanceRef && s.instanceRef === op.rebuildPredecessor;
    return replacement || predecessor;
  };
  // Up, and its gateway not answering: still starting (its machine came up with
  // Hatchabot), too busy, or it quit and Docker is starting it again. One look
  // cannot tell which: it was called FAILED, and its container went on under
  // that card, polling its bot (HB-2096, HB-2098). Waited for as after its
  // start, then; one that stays away is stopped, and the rule says so. The
  // agent is held from here to the end: another pass could be in this wait too.
  const away = (s: RuntimeStatus | undefined): boolean =>
    (s?.phase === 'starting' || (s?.phase === 'running' && !s.healthy)) && known(s) && (op.kind === 'rebuild' || !agent.pendingAction);
  if (away(status)) {
    const again = (mine?: Reservation) => resumeBackground(ctx, op, mine);
    if (!held?.held) return op.kind === 'rebuild' ? whileBusy(agent.id, 'rebuild', again) : whileBusy(agent.id, 'provision', again);
    const ref = agent.runtimeRef!;
    status = await waitForHealthy(provider, ref, ctx.sleep ?? defaultSleep, 120).catch((err: unknown) => {
      rethrowIfCrash(err);
      return provider.status(ref, true);
    });
    if (!stillRecovering()) return;
    if (away(status)) {
      await stopAndConfirm(provider, containerIn(status) ?? ref);
      status = await provider.status(ref, true);
    }
  }
  const base = ctx.logFor?.(agent.id) ?? (() => {});
  // "Not answering" is said by reconcile's own sweep; asked again every 10 minutes, it would repeat.
  const log = (e: string, d: Record<string, unknown>) => { if (e !== 'reconcile.host_unreachable') base(e, d); };
  // Up is not set up: a gateway that answers says nothing of the steps after
  // it — its git sources, connections, rebuild hook, schedules. Marked
  // running on health alone, a repo source was never cloned (audit #082).
  // Provision resumes setup on the existing volume. A rebuild also checks
  // the replacement revision and the recorded hook attempt below.
  // Each counts as replacing its files under its own take, not before it (HB-1491).
  if (op.kind === 'provision' && !agent.pendingAction && status?.phase === 'running' && status.healthy) {
    const r = await runProvisionSteps({
      store: ctx.store, operations: ctx.operations, secrets: ctx.secrets, provider, channel: ctx.channel, embedder: ctx.embedder, opsDoor: ctx.opsDoor, log: base,
      ...(ctx.sleep ? { sleep: ctx.sleep } : {}),
    }, agent.id, { reuse: held });
    if (r.agent.state === 'RUNNING') h.done('Interrupted by a restart after it came up; the rest of its setup ran again, and it is running.');
    else if (r.agent.state === 'FAILED') h.fail(r.agent.stateReason ?? 'Setup was interrupted by a restart — tap Retry.');
    else if (r.agent.pendingAction) h.fail('Setup was interrupted by a restart while it waited for a step from you — finish that step on its page.');
    else h.fail('Setup was interrupted by a restart.');
    return;
  }
  // A budget resume's rebuild whose budget pause is in force again now
  // (HB-1763 review 1): its end is judged as in the process, where the check
  // that judged it did not outlive the restart. Only one a resume asked for
  // (`budgetResume`, HB-1763 review 2): an owner's Rebuild of an agent its
  // budget paused ends as it would have, for the next pass. An operation an
  // older release made has no key; there a stopped agent's rebuild stands for one.
  const rp = op.params as { was?: { state?: unknown }; budgetResume?: unknown };
  const budgetResume = op.kind === 'rebuild' && ('budgetResume' in rp ? rp.budgetResume === true : rp.was?.state === 'STOPPED');
  const pause = op.params.budgetPause as BudgetPauseRow | undefined;
  const pausedNow = () => {
    if (pause) return !resumeStillAuthorized(ctx.store, pause, monthKey(Date.now(), machineTz()), 'rebuilt');
    const a = ctx.store.getAgent(agent.id);
    return !!a && pausedOverRebuild(ctx.store, a) !== undefined;
  };
  // A rebuild likewise: up after its new container was made, its steps after
  // health (sources, hook, parked schedules) had not run (HB-0301).
  if (!known(status)) {
    unidentifiedRebuild(ctx.store, agent.id, h);
    return;
  }
  if (op.kind === 'rebuild' && status?.phase === 'running' && status.healthy) {
    if (!op.params.buildRevision || status.buildRevision !== op.params.buildRevision || status.instanceRef !== op.params.replacementRef) {
      await whileBusy(agent.id, 'rebuild', async () => {
        const stop = budgetResume && pausedNow();
        if (stop) await stopAndConfirm(provider, status.instanceRef!);
        ctx.store.transact(() => {
          if (!ctx.store.getAgent(agent.id)?.rebuildOnStart) ctx.store.setRebuildOnStart(agent.id, new Date().toISOString());
          ctx.store.setAgentState(agent.id, stop ? 'STOPPED' : 'RUNNING');
          h.rolledBack('The container could not be verified as this rebuild. Its next Start will rebuild it.');
        }, 'immediate');
      }, { reuse: held });
      return;
    }
    const finishing = finishInterruptedRebuild({
      store: ctx.store, operations: ctx.operations, secrets: ctx.secrets, provider, channel: ctx.channel, embedder: ctx.embedder, opsDoor: ctx.opsDoor, log: base,
      ...(ctx.sleep ? { sleep: ctx.sleep } : {}),
      // Judged in the write that would say RUNNING, after its steps ran again.
      ...(budgetResume ? { keepRunning: () => !pausedNow() } : {}),
    }, agent.id, { reuse: held, op: h, verifiedRef: status.instanceRef });
    // The recovery its switch chained after it (HB-0832), while the agent is
    // on the source it was asked for: requeueRebuild chains it for a rebuild
    // queued again, and one finished here had none (HB-1445). Its slot is
    // reserved now, as a live switch's is; it runs once the rebuild put the
    // agent on that source, and never on a rebuild that failed.
    const recoverOn = (op.params as { recoverOn?: unknown }).recoverOn;
    if (typeof recoverOn === 'string' && recoverOn && agent.aiProfileId === recoverOn) ctx.recoverAfterRebuild?.(agent.id, finishing.catch(() => undefined), op.id);
    const r = await finishing;
    const outcome = h.get().params.rebuildOutcome;
    if (typeof outcome === 'string') h.done(outcome);
    else h.fail(r?.stateReason ?? 'The rebuild was interrupted by a restart — tap Retry.');
    return;
  }
  // A budget resume's rebuild, its container made and stopped, its pause in
  // force again: a restart while its end stopped it again, or before its new
  // container answered. It stays
  // stopped, as its pause has it, and owes the rebuild to its next start, so
  // a container whose steps after health may not have run is never started
  // as it is. Before, it was FAILED ("tap Retry"), and Retry ran it over its
  // budget (HB-1763 review 1).
  if (budgetResume && status?.phase === 'stopped' && ctx.store.transact(() => {
    if (!pausedNow() || ctx.store.getAgent(agent.id)?.state !== 'REBUILDING') return false;
    h.done(deferBudgetRebuild(ctx, agent.id, h, true).outcome);
    return true;
  }, 'immediate')) return;
  const result = ctx.store.transact(() => {
    const rule = applyReconcileRule(ctx.store, agent, status, log);
    if (op.kind === 'rebuild' && owesGatewayRenewal(agent) && ctx.store.getAgent(agent.id)?.state === 'FAILED') {
      ctx.store.setRebuildOnStart(agent.id, new Date().toISOString());
    }
    return rule;
  }, 'immediate');
  if (result === 'unknown') return; // still interrupted: the next pass asks again
  const after = ctx.store.getAgent(agent.id)!;
  if (after.state === 'RUNNING') h.done(`Interrupted by a restart; it was running again, so it is marked running.`);
  else if (after.state === 'FAILED') h.fail(after.stateReason ?? `The ${what} was interrupted by a restart — tap Retry.`);
  // A bot-token step answered before the restart: said by what it holds, by
  // the rule the routes' boot pass then acts on (routes.ts, resumeOperations).
  else if (after.pendingAction?.received) {
    if (after.webOnly) h.rolledBack('Interrupted by a restart after it was set to go on without a Telegram bot; setup goes on without one.');
    else if (await tokenKept(ctx, after.id)) h.rolledBack('Interrupted by a restart after its bot token came in; the token was kept, and setup starts again with it.');
    else h.fail('Interrupted by a restart as its bot token came in, before it was kept: the agent asks for the token again — paste it on its page.');
  }
  else if (after.pendingAction) h.fail('Setup was interrupted by a restart while it waited for a step from you — finish that step on its page.');
  else h.fail(`The ${what} was interrupted by a restart.`);
}

/** Whether a bot token pasted before the restart is held for this agent (telegramManual.ts, on disk). */
async function tokenKept(ctx: ResumeContext, agentId: string): Promise<boolean> {
  return !ctx.channel.waitingFor || await ctx.channel.waitingFor(agentId).catch(() => false);
}

/** Settle one interrupted operation; a recovery that itself fails is held with [Try again]. */
async function resumeOne(ctx: ResumeContext, op: Operation, askAttempts?: number): Promise<void> {
  // `op` was read before the wait for the busy flag: the owner may have
  // settled it meanwhile (a held move they chose to keep here). Only one still
  // as it was read is settled; one settled already was put back on hold
  // (audit, 2026-10-20).
  const settle = async (): Promise<ChoiceThen> => {
    if (op.agentId && ctx.store.agentHold(op.agentId, 'budget-pause') !== undefined) return;
    if (ctx.store.getOperation(op.id)?.status !== op.status) return;
    return runKind(ctx, op, undefined, askAttempts);
  };
  try {
    // A rebuild or setup is guarded in memory by its own task (re-queued here, it takes the busy flag at its turn).
    const then = op.agentId && !BACKGROUND_KINDS.includes(op.kind) ? await whileBusy(op.agentId, 'resume-operation', settle) : await settle();
    // Started again as Start starts it, now the rule has let go of the agent (a failure is on the record).
    if (then && op.agentId) await startAsStartDoes(ctx, op.id, op.agentId, false, then);
  } catch (err) {
    rethrowIfCrash(err);
    if (err instanceof AgentBusyError) return; // someone else is on it; the next pass will see
    const h = handleFor(ctx.operations, op.id);
    const was = h.get();
    // SQLite may still refuse the image service's claim. Keep the old row
    // eligible for the retry timer as soon as storage is writable.
    if (op.kind === 'base-build') return;
    const outcome = `Putting it right after a restart failed: ${boundedOperationOutcome(String(err instanceof Error ? err.message : err), 200)}`;
    if (['interrupted', 'running', 'held'].includes(was.status)) {
      if (op.kind === 'rebuild' && (was.step === 'hook-attempted' || was.step === 'hook-pending')) ctx.store.updateOperation(op.id, { status: 'interrupted' });
      else h.hold(outcome, { actions: [{ action: 'retry', label: 'Try again' }], recommended: 'retry' });
    }
    // A held share import out of its recipient's sight is run again at each
    // start and every ten minutes (HB-1714): its failure is logged when its
    // words change, not at every pass (HB-1714 review 1 #5).
    const sameAgain = op.status === 'held' && op.kind === 'import' && typeof op.params.shareId === 'string' && was.outcome === outcome;
    if (!sameAgain) ctx.logFor?.(op.agentId)('op.resume_failed', { op: op.id, error: boundedOperationOutcome(String(err), 300), errorMasked: true });
  }
}

/**
 * Every `running` row from an earlier process is interrupted; settle each by
 * its kind's rule. Independent agents are settled side by side (a move to
 * another Hatchabot may wait minutes for that server to answer).
 */
export async function resumeOperations(ctx: ResumeContext): Promise<void> {
  return startResumeOperations(ctx).all;
}

/** The boot's pass over the operations, under way (startResumeOperations). */
export interface ResumingOperations {
  /** Every operation settled, and the starts they left owed made (resumeOperations' promise). */
  all: Promise<void>;
  /**
   * This agent's own operations settled: those of the pass, and the start
   * one of them left owed (made once every operation is settled, as
   * before). At once for an agent with none. What waits only for its
   * agent (the settings an earlier process had still to put on its
   * container, HB-0839) waits for this, not for `all`: a move of another
   * agent waiting minutes for another server holds up no one else.
   * Never rejects.
   */
  settledFor(agentId: string): Promise<void>;
}

/**
 * Share imports held with Try again whose draft is gone (HB-1714): an older
 * release held one when the runner it was imported onto was removed, and
 * deleted its draft. Its recipient cannot see it or its Try again, which the
 * operations list shows only on an agent they still have. Its restart rule
 * needs nothing but the store and the secrets now (resumeShareImport), so it
 * runs again at each start and in the ten-minute pass, as Try again would:
 * the draft's credentials go, and the delivery goes back to the inbox (or,
 * for an older release's, its words reach the recipient in Activity). One
 * whose draft is still there waits for its recipient's own Try again.
 */
function heldShareImportsOutOfSight(ctx: ResumeContext): Operation[] {
  return ctx.store.operationsWithStatus(['held']).filter((op) => {
    if (op.kind !== 'import' || typeof op.params.shareId !== 'string') return false;
    if (!op.recovery?.actions.some((a) => a.action === 'retry')) return false;
    const draft = op.agentId ? ctx.store.getAgent(op.agentId) : undefined;
    return !draft || draft.state === 'DELETED';
  });
}

// A budget stop can defer these past boot. A queue owned by this process
// already has its worker, including while it waits for a slot.
function queuedBeforeBoot(ctx: ResumeContext): Operation[] {
  return ctx.store.operationsWithStatus(['queued']).filter(op => op.bootId !== currentBootId() && (op.kind === 'rebuild' || op.kind === 'base-build' || !Object.hasOwn(operationRules, op.kind)));
}

/** resumeOperations, with each agent's own part of it to wait for. */
export function startResumeOperations(ctx: ResumeContext): ResumingOperations {
  ctx.store.moveReceipts.endInterruptedMoveLeases(currentBootId());
  RECOVERY_AT_START.holds['owed-hook-attempt'].resume(ctx.store, ctx.operations.journal);
  markInterrupted(ctx.operations);
  // Rebuilds still waiting their turn when the last process ended: queued again.
  const queued = queuedBeforeBoot(ctx);
  const ops = [...ctx.store.operationsWithStatus(['interrupted']), ...heldShareImportsOutOfSight(ctx),
    ...ctx.store.rebuildsOwingContext()];
  const byAgent = new Map<string, Array<Promise<void>>>();
  const settling = [...queued, ...ops].map((op) => {
    const p = resumeOne(ctx, op);
    if (op.agentId) byAgent.set(op.agentId, [...(byAgent.get(op.agentId) ?? []), p]);
    return p;
  });
  // Then the downloads a restart cut off, each started again (HB-1479).
  const all = Promise.allSettled(settling).then(() => startsStillOwed(ctx))
    .then(() => RECOVERY_AT_START.holds['download-stop'].resume({ store: ctx.store, startStopped: ctx.startStopped, isInFlight: ctx.isInFlight, logFor: (id) => ctx.logFor?.(id) ?? (() => {}) }));
  const owesStart = (agentId: string): boolean => {
    try {
      return ctx.store.operationsOwingStart().some((op) => op.agentId === agentId && startOwedIn(op) !== currentBootId())
        || ctx.store.agentHold(agentId, 'download-stop') !== undefined;
    } catch { return false; }
  };
  return {
    all,
    settledFor: async (agentId) => {
      await Promise.allSettled(byAgent.get(agentId) ?? []);
      if (owesStart(agentId)) await all.catch(() => undefined);
    },
  };
}

/**
 * The owner's choice on a held operation. Only an action the operation
 * offers; `retry` re-runs the kind's restart rule.
 */
export async function recoverOperation(ctx: ResumeContext, opId: string, action: string): Promise<Operation> {
  const op = ctx.store.getOperation(opId);
  if (!op) throw new RecoverError('Not found', 404);
  if (op.status !== 'held') throw new RecoverError('There is nothing to choose: this operation is not waiting on you.');
  if (!op.recovery?.actions.some((a) => a.action === action)) {
    throw new RecoverError(`"${action}" is not one of this operation's choices.`, 400);
  }
  // "Try again" (offered when putting it right failed) runs the kind's restart
  // rule again; the other choices are the kind's own.
  const own = CHOICES.has(op.kind) && (action !== 'retry' || OWN_RETRY.has(op.kind));
  // Run under the busy flag taken here, which the restart rule goes on under
  // rather than take it again (HB-0301): its reservation, handed on.
  const run = (held?: Reservation) => runKind(ctx, op, own ? action : undefined, undefined, held);
  let then: ChoiceThen;
  try {
    then = op.agentId ? await whileBusy(op.agentId, 'recover-operation', run) : await run();
  } catch (err) {
    if (err instanceof PendingClassDetachError) throw new RecoverError(err.userMessage);
    if (err instanceof UnconfirmedStop) throw new RecoverError(err.message);
    if (err instanceof AgentBusyError) throw new RecoverError('It is busy with this already — wait a moment.');
    const msg = (err as { userMessage?: string }).userMessage;
    if (msg) throw new RecoverError(msg);
    throw err;
  }
  // A choice that ends with a start: as the Start button starts it, now the
  // choice has let go of the agent (startStopped takes the busy flag itself).
  if (then && op.agentId) {
    const said = await startAsStartDoes(ctx, op.id, op.agentId, true, then);
    if (said) throw new RecoverError(said);
  }
  return ctx.store.getOperation(opId)!;
}

/**
 * A move to another Hatchabot held because that server did not say whether
 * the agent arrived: asked again on a timer until it answers (the design's
 * "retry the question every 10 minutes"). Start stays refused meanwhile.
 */
export async function retryHeldOperations(ctx: ResumeContext): Promise<void> {
  RECOVERY_AT_START.holds['owed-hook-attempt'].resume(ctx.store, ctx.operations.journal);
  for (const op of queuedBeforeBoot(ctx)) await resumeOne(ctx, op);
  const unsettled = ctx.store.operationsWithStatus(['running']).filter((op) => (op.kind === 'base-build' && op.step === 'checking-tags')
    || (op.kind === 'rebuild' && !!op.agentId && !!op.step && !ctx.isInFlight?.(op.agentId)
      && (op.step === 'rebuilt' || ctx.store.getAgent(op.agentId)?.state === 'REBUILDING')));
  // One the boot pass could not take (the agent was busy then) is settled now.
  // Side by side, as there: a rebuild may wait minutes for its gateway.
  await Promise.all([...unsettled, ...ctx.store.operationsWithStatus(['interrupted'])].map((op) => resumeOne(ctx, op)));
  for (const op of ctx.store.rebuildsOwingContext()) await resumeOne(ctx, op);
  // A share import out of its recipient's sight, whose last try failed (HB-1714).
  for (const op of heldShareImportsOutOfSight(ctx)) await resumeOne(ctx, op);
  // A settlement write can fail all the way out of the mover. resumeOne takes
  // the agent reservation, so a worker still delivering its archive wins.
  for (const op of ctx.store.operationsWithStatus(['running', 'held'])) {
    if (op.kind !== 'migrate') continue;
    const retry = op.status === 'running' ? stepReached(op.kind, op.step, 'exported')
      : op.recovery?.actions.some(a => a.action === 'retry');
    if (retry) await resumeOne(ctx, op, 1);
  }
  ctx.store.moveReceipts.maintainMoveReceipts();
}

export function startOperationRetryLoop(ctx: ResumeContext, intervalMs = 10 * 60_000, shutdown?: AppShutdown): NodeJS.Timeout {
  const running = underWay();
  const timer = setInterval(() => {
    const pass = running.tryEnter();
    if (!pass) return;
    const work = () => retryHeldOperations(ctx);
    void (shutdown ? shutdown.run(work) : work()).catch(() => {}).finally(pass);
  }, intervalMs);
  timer.unref();
  return shutdown ? shutdown.timer(timer) : timer;
}

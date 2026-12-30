import { boundedOperationOutcome, redactConsoleRecord, redactSnapshotLabel, redactSnapshotOutcome } from '../../domain/consoleIdentityShape.js';
import { trackedWork } from '../../util/appShutdown.js';
import { randomUUID } from 'node:crypto';
import type { OpKind } from '../../domain/types.js';
export type { OpKind } from '../../domain/types.js';
import type { OperationRow, Store } from '../../store/store.js';

/**
 * Durable operations (docs/operations-and-one-interface-design.md, Part A).
 *
 * A long change — a move, a move to another Hatchabot, an import — records
 * itself in the `operations` table as it goes: what was asked, the last step
 * known to be done, the outcome, and what the owner may do next. A restart in
 * the middle then leaves a row in status `running` from another process
 * (another boot id), which `resumeOperations()` (operationsResume.ts) finishes
 * or undoes on purpose, or holds for the owner when the direction is not
 * certain.
 *
 * An agent with an operation that is not over (running, interrupted, held) is
 * busy ON DISK: Start, Rebuild, Archive, Move, Delete and Wake refuse with its
 * outcome line (`operationRefusal`). The in-memory busy flag (busy.ts) stays
 * for short operations and for reconcile.
 */

/**
 * The long operations that replace an agent's files. A snapshot taken by hand
 * is refused under one, and one that read the files while one began is not
 * kept (HB-0566).
 */
export const FILES_REPLACED_BY: ReadonlySet<string> = new Set<OpKind>([
  'move-host', 'migrate', 'import', 'restore-backup', 'restore-snapshot', 'provision', 'rebuild', 'archive', 'app-update', 'app-rollback',
  'adopt-workspace',
]);
/**
 * Which operations make, replace or move an agent's runtime: its container,
 * the image that runs in it, or the machine it is on. A rebuild keeps the
 * runtime's name (`previousRef`), and an agent with no image of its own is
 * rebuilt on the fleet default as it is then, so the agent's row alone does
 * not tell (usage/budgets.ts settleOwnerStarts, HB-1709; sources/aiSources.ts,
 * HB-1713). Every kind is placed here, so a new one fails the typecheck until
 * it is. A restore of a backup or a snapshot, and an adopt, keep the same
 * container and host, and start nothing that was stopped.
 */
export const REMAKES_RUNTIME: Record<OpKind, boolean> = {
  provision: true, rebuild: true, 'move-host': true, migrate: true, import: true,
  'restore-backup': false, 'restore-snapshot': false, 'adopt-workspace': false,
  // Not STOPPED or RUNNING after it; back from it is a `provision`.
  archive: false, unarchive: false,
  'app-install': false, 'app-update': false, 'app-rollback': false,
  // No agent of their own: never among an agent's operations.
  'install-image': false, 'base-build': false, 'backup-run': false, 'restore-drill': false,
};

const nonRemakes = Object.keys(REMAKES_RUNTIME).filter(kind => !REMAKES_RUNTIME[kind as OpKind]);

/**
 * Was this agent's runtime remade, or being remade, at any time since
 * `since`: an operation that remakes it (REMAKES_RUNTIME) asked for since, or
 * not over by then. What a check of its runtime begun at `since` judged may
 * no longer be what it runs (HB-1713). This relies on every remake having an
 * operation row: there is no other today.
 */
export function runtimeRemadeSince(store: Pick<Store, 'listOperations'>, agentId: string, since: string): boolean {
  return store.listOperations([agentId], -1, { exceptKinds: nonRemakes }).some((op) => REMAKES_RUNTIME[op.kind as OpKind] === true &&
    (op.requestedAt >= since || !op.finishedAt || op.finishedAt >= since));
}
const filesReplacing = new Map<string, number>();
/**
 * Counted here as an operation row begins or starts, but not for a setup or
 * a rebuild: each counts under its own take (provisioning/: runProvisionSteps,
 * rebuildAgent, finishInterruptedRebuild), which came after its row began,
 * so one another holder refused counted all the same, and a snapshot or an
 * access check at that moment was dropped for nothing (HB-1491).
 */
const countsAsItsRowBegins = (kind: string): boolean => FILES_REPLACED_BY.has(kind) && !BACKGROUND_KINDS.includes(kind);
/** A change that replaces the agent's files has started running, or started again after a restart (counted in memory, by agent). */
export function noteFilesReplacing(agentId: string): void {
  filesReplacing.set(agentId, (filesReplacing.get(agentId) ?? 0) + 1);
}
/** How many such changes have begun on it: a snapshot reads this before and after it reads the files. */
export function filesReplacingCount(agentId: string): number {
  return filesReplacing.get(agentId) ?? 0;
}
/** A deleted agent's count goes with it. */
export function forgetFilesReplacing(agentId: string): void {
  filesReplacing.delete(agentId);
}

export type OpStatus = OperationRow['status'];
export type Operation = OperationRow;

/**
 * What to do when a restart cut the operation off right after this step:
 * nothing was changed; undo it; finish it; ask another server; or hold it for
 * the owner's choice (a restore half-written: either way is right).
 */
export type AfterStep = 'nothing' | 'undo' | 'finish' | 'ask' | 'hold';

export interface StepDef {
  key: string;
  /** For the owner: "copying its memory in". */
  label: string;
  /** Changes something that is not put back by itself (stops, removes, flips). */
  destructive: boolean;
  after: AfterStep;
}

/**
 * Each kind's steps, in order. The resume rules (operationsResume.ts) read
 * `after` for the last step done; the page reads the label and position
 * ("step 4 of 9: copying its memory in").
 */
export const STEPS: Partial<Record<OpKind, StepDef[]>> = {
  'move-host': [
    { key: 'checked', label: 'both machines answered and are different machines', destructive: false, after: 'nothing' },
    { key: 'stopped', label: 'stopped here', destructive: true, after: 'undo' },
    { key: 'exported', label: 'its memory copied out', destructive: false, after: 'undo' },
    { key: 'target-created', label: 'made on the other machine', destructive: false, after: 'undo' },
    { key: 'state-copied', label: 'its memory copied in', destructive: false, after: 'undo' },
    { key: 'host-flipped', label: 'recorded on the other machine', destructive: true, after: 'finish' },
    { key: 'target-configured', label: 'its settings written there', destructive: false, after: 'finish' },
    { key: 'target-started', label: 'started there', destructive: false, after: 'finish' },
    { key: 'settled', label: 'running there', destructive: false, after: 'finish' },
    { key: 'source-removed', label: 'the old copy removed', destructive: true, after: 'finish' },
  ],
  migrate: [
    { key: 'preflight-ok', label: 'the other Hatchabot is ready for it', destructive: false, after: 'nothing' },
    { key: 'exported', label: 'stopped here and packed up', destructive: true, after: 'ask' },
    { key: 'answered', label: 'the other Hatchabot answered', destructive: false, after: 'ask' },
  ],
  import: [
    { key: 'row-made', label: 'its record made', destructive: false, after: 'undo' },
    { key: 'members', label: 'its members added', destructive: false, after: 'undo' },
    { key: 'channel', label: 'its bot added', destructive: false, after: 'undo' },
    { key: 'env', label: 'its environment added', destructive: false, after: 'undo' },
    { key: 'created', label: 'its container made', destructive: false, after: 'undo' },
    { key: 'state-copied', label: 'its memory copied in', destructive: false, after: 'undo' },
    { key: 'configured', label: 'its settings written', destructive: false, after: 'undo' },
    { key: 'started', label: 'started', destructive: false, after: 'undo' },
    { key: 'settled', label: 'its skills settled', destructive: false, after: 'undo' },
  ],
  'restore-backup': [
    { key: 'stopped', label: 'stopped for the restore', destructive: true, after: 'undo' },
    { key: 'safety-taken', label: 'a copy of how it was saved to disk', destructive: false, after: 'hold' },
    { key: 'replaced', label: "that night's copy written in", destructive: true, after: 'hold' },
    { key: 'reapplied', label: 'its current settings put back over it', destructive: false, after: 'finish' },
  ],
  'restore-snapshot': [
    { key: 'safety-taken', label: 'a snapshot of how its files were taken', destructive: false, after: 'hold' },
    { key: 'file-written', label: 'writing its files', destructive: true, after: 'hold' },
    { key: 'written', label: 'its files written', destructive: false, after: 'finish' },
  ],
  archive: [
    { key: 'stopped', label: 'stopped', destructive: true, after: 'undo' },
    { key: 'bot-released', label: 'its bot given back', destructive: true, after: 'finish' },
    { key: 'archived', label: 'put in the archive', destructive: false, after: 'finish' },
  ],
  // A workspace copied into an agent (adopt.ts, HB-0980): the extract is not
  // atomic, so one cut off in the copy is held for the owner (Adopt again).
  'adopt-workspace': [
    { key: 'packed', label: 'the folder packed up', destructive: false, after: 'nothing' },
    { key: 'stopped', label: 'stopped for the copy', destructive: true, after: 'hold' },
    { key: 'copied', label: 'its workspace copied in', destructive: true, after: 'finish' },
    { key: 'started', label: 'started again', destructive: false, after: 'finish' },
  ],
  'app-install': appSteps(),
  'app-update': appSteps(),
  'app-rollback': [
    { key: 'switching', label: 'switching back', destructive: true, after: 'hold' },
    { key: 'tasks', label: 'its scheduled tasks set', destructive: false, after: 'hold' },
  ],
};

/** An install or update: nothing live changes before the switch (apps.ts, installRelease). */
function appSteps(): StepDef[] {
  return [
    { key: 'unpacked', label: 'its code copied in', destructive: false, after: 'nothing' },
    { key: 'configured', label: 'its configuration staged', destructive: false, after: 'nothing' },
    { key: 'tested', label: 'its tests passed', destructive: false, after: 'nothing' },
    { key: 'switching', label: 'switching to it', destructive: true, after: 'hold' },
    { key: 'switched', label: 'switched to it', destructive: true, after: 'hold' },
    { key: 'tasks', label: 'its scheduled tasks set', destructive: false, after: 'hold' },
  ];
}

/**
 * Kinds whose live guard is in memory (the rebuild queue's `inflight`, the
 * busy flag). They are recorded so a restart keeps a queued rebuild and
 * settles one cut off, but in the process running them they never refuse
 * anything on disk (Start, Archive and Delete wait on a rebuild as they always
 * did; store.activeOperationFor leaves them out), and their lines stay in the
 * journal: their own events (runtime.rebuilt, provision.failed…) are the
 * timeline's.
 */
export const BACKGROUND_KINDS: readonly string[] = ['rebuild', 'provision'];

const KIND_LABEL: Record<string, string> = {
  'move-host': 'Move to another machine',
  migrate: 'Move to another Hatchabot',
  import: 'Import',
  'restore-backup': 'Restore from a backup',
  'restore-snapshot': 'Restore from a snapshot',
  provision: 'Setup',
  rebuild: 'Rebuild',
  archive: 'Archive',
  unarchive: 'Restore from the archive',
  'app-install': 'App install',
  'app-update': 'App update',
  'app-rollback': 'App roll back',
  'install-image': 'Image install',
  'base-build': 'Base image build',
  'backup-run': 'Backup',
  'restore-drill': 'Restore drill',
  'adopt-workspace': 'Workspace adopt',
};

const ACTIVE: OpStatus[] = ['queued', 'running', 'interrupted', 'held'];

/** This process. A `running` row with another boot id was cut off by a restart. */
let bootId = `boot_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
export function currentBootId(): string {
  return bootId;
}
/** Tests: start a "new process" (the old one's running rows are now interrupted). */
export function newBootForTests(): string {
  bootId = `boot_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  return bootId;
}

/** Where an operation's lines go besides its agent's timeline: the process's log. */
export type OperationJournal = (event: string, detail: Record<string, unknown>) => void;

/** What of the store the recorder reads and writes: the operations' rows, and the agent's timeline line. */
export type OperationStore = Pick<Store, 'insertOperation' | 'getOperation' | 'updateOperation' | 'operationsWithStatus' | 'recordEvent' | 'afterCommit'>;

/**
 * Who records the long operations (HB-1654): the store their rows are kept
 * in and the journal their lines go to. The boot makes one over its store
 * and the app's log to mark the last process's interrupted (index.ts), and
 * the routes one over the same store and the journal the boot hands them
 * (routes.ts), for everything that begins an operation or settles one
 * (operationsResume.ts), so each instance's lines go to its own journal.
 * Until HB-1654 the journal was set once on this module, and an operation
 * begun where nothing had set it wrote its lines nowhere.
 */
export interface OperationRecorder {
  readonly store: OperationStore;
  readonly journal: OperationJournal;
}

export function createOperationRecorder(store: OperationStore, journal: OperationJournal): OperationRecorder {
  return Object.freeze({ store, journal });
}

/** `runInBackground` with its recorder bound: what a route is handed (RouteContext.runInBackground). */
export type BackgroundRunner = <T>(
  run: (onOperation: (id: string) => void) => Promise<T>,
  opts?: { readyAt?: string; onError?: (err: unknown, opId: string) => void },
) => Promise<Background<T>>;
/**
 * Tests only: called before each step is recorded. Throwing `SimulatedCrash`
 * there stops the operation as a killed process would — the orchestrators
 * rethrow it before any rollback (`rethrowIfCrash`), so the state is left as a
 * restart would find it.
 */
let stepHook: ((op: Operation, key: string) => void) | undefined;
export function setStepHookForTests(fn: typeof stepHook): void {
  stepHook = fn;
}
export class SimulatedCrash extends Error {
  constructor() {
    super('simulated process death');
    this.name = 'SimulatedCrash';
  }
}
/** First line of every catch that rolls back: a (simulated) dead process rolls nothing back. */
export function rethrowIfCrash(err: unknown): void {
  if (err instanceof SimulatedCrash) throw err;
}

export interface Recovery {
  actions: Array<{ action: string; label: string }>;
  recommended?: string;
}

export interface OpHandle {
  readonly id: string;
  /** A queued operation starts now, in this process. */
  start(): void;
  /** The last step confirmed done; `detail` (never a secret) is merged into params. */
  step(key: string, detail?: Record<string, unknown>): void;
  done(outcome: string): void;
  fail(err: unknown, recovery?: Recovery): void;
  rolledBack(why: string): void;
  hold(outcome: string, recovery: Recovery): void;
  /** The row as stored now. */
  get(): Operation;
}

function event({ store, journal }: OperationRecorder, op: Operation, name: string, detail: Record<string, unknown>): void {
  const d = { op: op.id, kind: op.kind, ...detail };
  journal(name, { agentId: op.agentId, ...(op.hostId ? { hostId: op.hostId } : {}), ...d });
  // A machine's operation (an image copy, a backup run) has no agent: the
  // Activity list reads it from the operations table itself (GET /v1/events).
  if (!op.agentId || BACKGROUND_KINDS.includes(op.kind)) return;
  try {
    store.recordEvent(op.agentId, name, d);
  } catch {
    /* a timeline write must never break the operation it describes */
  }
}

function stepsOf(kind: string): StepDef[] | undefined {
  return Object.hasOwn(STEPS, kind) ? STEPS[kind as OpKind] : undefined;
}

export function kindLabel(kind: string): string {
  return Object.hasOwn(KIND_LABEL, kind) ? KIND_LABEL[kind]! : kind;
}

/** The step's place and words, for the page: "step 4 of 9: copying its memory in". */
export function stepInfo(kind: string, key: string | null | undefined): { n: number; of: number; label: string } | undefined {
  const steps = stepsOf(kind);
  if (!steps || !key) return undefined;
  const i = steps.findIndex((s) => s.key === key);
  if (i < 0) return undefined;
  return { n: i + 1, of: steps.length, label: steps[i]!.label };
}

/** Is step `a` at or after step `b` in this kind's list? (An unknown `a` is before everything.) */
export function stepReached(kind: string, a: string | null | undefined, b: string): boolean {
  const steps = stepsOf(kind) ?? [];
  const ia = steps.findIndex((s) => s.key === a);
  const ib = steps.findIndex((s) => s.key === b);
  return ia >= 0 && ib >= 0 && ia >= ib;
}

export function handleFor(operations: OperationRecorder, id: string): OpHandle {
  const { store } = operations;
  const get = (): Operation => {
    const op = store.getOperation(id);
    if (!op) throw new Error(`operation ${id} is gone`);
    return op;
  };
  const finish = (status: OpStatus, outcome: string, recovery: Recovery | null, name: string) => {
    const now = new Date().toISOString();
    const over = !ACTIVE.includes(status);
    const was = store.getOperation(id);
    // Tests: a death after the last step, before the outcome is written.
    if (stepHook && was) stepHook(was, `#${status}`);
    const op = store.updateOperation(id, { status, outcome: boundedOperationOutcome(outcome), recovery, finishedAt: over ? now : null })!;
    notify(id);
    // Held again with the same words (the 10-minute question to another
    // server): one line in the timeline, not one every ten minutes.
    if (was?.status === status && was.outcome === op.outcome) return;
    event(operations, op, name, {
      outcome: op.outcome,
      ...(op.kind === 'restore-snapshot' && op.params.labelMasked === true ? { labelMasked: true } : {}),
      ...(recovery ? { recovery: recovery.actions.map((a) => a.action) } : {}),
    });
  };
  return {
    id,
    start() {
      const op = store.updateOperation(id, { status: 'running', bootId: currentBootId() });
      if (op?.agentId && countsAsItsRowBegins(op.kind)) noteFilesReplacing(op.agentId);
      if (op) event(operations, op, 'op.started', { label: kindLabel(op.kind) });
    },
    step(key, detail) {
      const op = get();
      if (stepHook) stepHook(op, key);
      const info = stepInfo(op.kind, key);
      const params = detail ? { ...op.params, ...detail } : op.params;
      store.updateOperation(id, { step: key, stepAt: new Date().toISOString(), ...(detail ? { params } : {}) });
      event(operations, op, 'op.step', { step: key, label: info?.label ?? key, ...(info ? { n: info.n, of: info.of } : {}) });
      notify(id);
    },
    done(outcome) { finish('succeeded', outcome, null, 'op.done'); },
    fail(err, recovery) {
      const msg = err instanceof Error ? ((err as { userMessage?: string }).userMessage ?? err.message) : String(err);
      finish('failed', msg, recovery ?? null, 'op.failed');
    },
    rolledBack(why) { finish('rolled_back', why, null, 'op.rolled_back'); },
    hold(outcome, recovery) { finish('held', outcome, recovery, 'op.held'); },
    get,
  };
}

/**
 * Start recording an operation. `params` is JSON and never a secret: host
 * ids, peer id, wasRunning, the memory-search key row's HASHES, refs.
 */
export function beginOperation(
  operations: OperationRecorder,
  kind: OpKind,
  agentId: string | null,
  params: Record<string, unknown>,
  opts: { hostId?: string; requestedBy?: string; queued?: boolean } = {},
): OpHandle {
  const { store } = operations;
  const now = new Date().toISOString();
  const id = `op_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  store.insertOperation({
    id, agentId, hostId: opts.hostId ?? null, kind, requestedBy: opts.requestedBy ?? null,
    requestedAt: now, params, step: null, stepAt: null, status: opts.queued ? 'queued' : 'running', outcome: null,
    recovery: null, bootId: currentBootId(), updatedAt: now, finishedAt: null,
  });
  // An aborted draft never started replacing files. Queued work counts at start().
  if (!opts.queued && agentId && countsAsItsRowBegins(kind)) store.afterCommit(() => noteFilesReplacing(agentId));
  const op = store.getOperation(id)!;
  // A queued one says "started" when it does (start()).
  if (!opts.queued) event(operations, op, 'op.started', { label: kindLabel(kind) });
  return handleFor(operations, id);
}

// ---- what the page and the CLI show (phase 3) -------------------------------

/** One operation's words: what it is, while it runs, once it is done. */
export interface OpTitles {
  /** "Move to Laptop runner" */
  what: string;
  /** "Moving to Laptop runner" */
  doing: string;
  /** "Moved to Laptop runner" */
  done: string;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? boundedOperationOutcome(v.trim(), 80) : undefined);

/** From the kind and its params (never a secret): host and server names, a date, a label, an app. */
export function operationTitles(kind: string, params: Record<string, unknown> | null | undefined): OpTitles {
  const p = params ?? {};
  const three = (what: string, doing: string, done: string): OpTitles => ({ what, doing, done });
  switch (kind) {
    case 'move-host': {
      const to = str(p.toName);
      return to ? three(`Move to ${to}`, `Moving to ${to}`, `Moved to ${to}`) : three('Move to another machine', 'Moving to another machine', 'Moved to another machine');
    }
    case 'migrate': {
      const to = str(p.peerName);
      return to ? three(`Move to ${to}`, `Moving to ${to}`, `Moved to ${to}`) : three('Move to another Hatchabot', 'Moving to another Hatchabot', 'Moved to another Hatchabot');
    }
    case 'import': {
      // A clone and a new child are made as imports (transfer/copies.ts), with the name they were made from (HB-1297).
      const of = str(p.cloneOf), child = str(p.childOf);
      if (of) return three(`Clone of ${of}`, `Cloning ${of}`, `Cloned ${of}`);
      if (child) return three(`New child of ${child}`, `Making a child of ${child}`, `Made a child of ${child}`);
      return three('Import', 'Importing', 'Imported');
    }
    case 'restore-backup': {
      const d = str(p.date);
      return d ? three(`Restore from the ${d} backup`, `Restoring from the ${d} backup`, `Restored from the ${d} backup`)
        : three('Restore from a backup', 'Restoring from a backup', 'Restored from a backup');
    }
    case 'restore-snapshot': {
      const l = typeof p.label === 'string' ? str(redactSnapshotLabel(p.label, p.labelMasked === true)) : undefined;
      return l ? three(`Restore of its files from "${l}"`, `Restoring its files from "${l}"`, `Restored its files from "${l}"`)
        : three('Restore from a snapshot', 'Restoring from a snapshot', 'Restored from a snapshot');
    }
    case 'archive': return three('Archive', 'Archiving', 'Archived');
    case 'unarchive': return three('Restore from the archive', 'Restoring from the archive', 'Restored from the archive');
    case 'app-install': { const a = str(p.app); return three(`Install of ${a ?? 'its app'}`, `Installing ${a ?? 'its app'}`, `Installed ${a ?? 'its app'}`); }
    case 'app-update': { const a = str(p.app); return three(`Update of ${a ?? 'its app'}`, `Updating ${a ?? 'its app'}`, `Updated ${a ?? 'its app'}`); }
    case 'app-rollback': { const a = str(p.app); return three(`Roll back of ${a ?? 'its app'}`, `Rolling back ${a ?? 'its app'}`, `Rolled back ${a ?? 'its app'}`); }
    case 'install-image': {
      const h = str(p.host);
      return h ? three(`Image install on ${h}`, `Copying the image to ${h}`, `Copied the image to ${h}`) : three('Image install', 'Copying the image', 'Copied the image');
    }
    case 'base-build': {
      const v = str(p.version);
      return v ? three(`Base image build for OpenClaw ${v}`, `Building a base image for OpenClaw ${v}`, `Built a base image for OpenClaw ${v}`)
        : three('Base image build', 'Building a base image', 'Built a base image');
    }
    case 'backup-run': return three('Backup', 'Backing up', 'Backed up');
    case 'restore-drill': return three('Restore drill', 'Drilling a restore from the backups', 'Restore drill passed');
    case 'adopt-workspace': return three('Workspace adopt', 'Adopting a workspace', 'Adopted a workspace');
    case 'rebuild': return three('Rebuild', 'Rebuilding', 'Rebuilt');
    case 'provision': return three('Setup', 'Setting up', 'Set up');
    default: { const k = kindLabel(kind); return three(k, k, k); }
  }
}

/** The Activity row's words for how it ended (or where it is): "Moved to Laptop runner", "Move to Laptop runner failed". */
export function operationSummary(kind: string, status: string, params: Record<string, unknown> | null | undefined): string {
  const t = operationTitles(kind, params);
  switch (status) {
    case 'succeeded': return t.done;
    case 'failed': return `${t.what} failed`;
    case 'rolled_back': return `${t.what} undone`;
    case 'held': return `${t.what} is waiting for your choice`;
    case 'interrupted': return `${t.what} was interrupted by a restart`;
    case 'queued': return `${t.what} is waiting its turn`;
    default: return t.doing;
  }
}

/** The timeline event an operation's status reads as (the Activity row's colour). */
export const STATUS_EVENT: Record<string, string> = {
  queued: 'op.started', running: 'op.started', succeeded: 'op.done', failed: 'op.failed',
  rolled_back: 'op.rolled_back', held: 'op.held', interrupted: 'op.interrupted',
};

/** How long it took, as people say it: "40 s", "3 min", "2 h 5 min", "3 days". */
export function spanWords(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${Math.max(s, 1)} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h${m % 60 ? ` ${m % 60} min` : ''}`;
  return `${Math.round(h / 24)} days`;
}

/** What a finished operation leaves for the caller that asked (the old synchronous answers), never a secret. */
function operationResult(op: Operation): Record<string, unknown> | undefined {
  const p = op.params ?? {};
  if (op.kind === 'restore-snapshot') {
    return { restored: Array.isArray(p.restored) ? p.restored : [], ...(typeof p.safetySnapshotId === 'string' ? { safetySnapshotId: p.safetySnapshotId } : {}) };
  }
  if (op.kind === 'migrate') {
    return { movedTo: str(p.peerName), ...(typeof p.remoteAgentId === 'string' ? { remoteAgentId: p.remoteAgentId } : {}) };
  }
  if (op.kind === 'move-host') return { movedTo: str(p.toName), hostId: typeof p.to === 'string' ? p.to : undefined };
  return undefined;
}

// ---- running one in the background (phase 3) ---------------------------------

/** Called when an operation's row changes (a step, an outcome): runInBackground's waits. */
const watchers = new Map<string, Set<() => void>>();
function notify(id: string): void {
  for (const fn of [...(watchers.get(id) ?? [])]) fn();
}
function watch(id: string, fn: () => void): () => void {
  let set = watchers.get(id);
  if (!set) watchers.set(id, (set = new Set()));
  set.add(fn);
  return () => { set!.delete(fn); if (!set!.size) watchers.delete(id); };
}

/**
 * The kinds whose end starts the agent as Start does, with what follows a
 * start: a backup restore that found it running (restartAfterRestore, its
 * `afterStart`), and an adopt (its StartAfter). Any other leaves it as it
 * found it (routes.ts: the boot's pass for what follows a start waits for
 * one of those to be over instead, HB-0833 review).
 */
export const STARTS_IT_AT_ITS_END: ReadonlySet<string> = new Set<OpKind>(['restore-backup', 'adopt-workspace']);

/**
 * Settles true once the agent has no operation that is not over, looked at
 * whenever its operation's row changes and every `everyMs` besides (a row
 * ended where nothing here is told); false once `signal` aborts (shutdown).
 * Never rejects.
 */
export async function operationsOverFor(store: Store, agentId: string, signal?: AbortSignal, everyMs = 60_000): Promise<boolean> {
  for (;;) {
    if (signal?.aborted) return false;
    let op: OperationRow | undefined;
    try { op = store.activeOperationFor(agentId); } catch { return false; } // the database is closing
    if (!op) return true;
    const id = op.id;
    await new Promise<void>((resolve) => {
      const done = (): void => { unwatch(); clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
      const unwatch = watch(id, () => { try { const now = store.getOperation(id); if (!now || !ACTIVE.includes(now.status)) done(); } catch { done(); } });
      const timer = setTimeout(done, everyMs);
      timer.unref?.();
      signal?.addEventListener('abort', done, { once: true });
    });
  }
}

/** The archive may have landed after export. Only the mover can establish a
 * terminal outcome then, even when its attempt to save that outcome failed. */
export function recordUnexpectedOperationError(operations: OperationRecorder, row: Operation, err: unknown): void {
  const op = handleFor(operations, row.id);
  if (row.kind === 'migrate' && stepReached(row.kind, row.step, 'exported')) {
    op.hold('Hatchabot could not record the move outcome. Check the destination again before starting this copy.',
      { actions: [{ action: 'retry', label: 'Check the destination again' }], recommended: 'retry' });
  } else op.fail(err);
}

export type Background<T> =
  /** The operation began (and reached `readyAt`): the request answers 202 now; the work goes on. */
  | { started: true; opId: string; done: Promise<T | undefined> }
  /** The work ended before that: a quick end, with the old answer. */
  | { started: false; value: T };

/**
 * Run a long change so its request can answer as soon as the operation has
 * begun: `run` is the orchestrator call, given the `onOperation` hook it
 * reports its row's id through. Resolves `started` once the row exists — and,
 * with `readyAt`, once it has reached that step (a move to another Hatchabot
 * waits for the other server's preflight, so its refusal is still the
 * request's answer) or is over. A refusal thrown before that rejects, so the
 * route answers it synchronously, as before.
 *
 * After `started`, the work goes on in this process. What it throws is the
 * operation's outcome (the orchestrators record it); one that escapes without
 * an outcome is recorded here. A move past export is held for reconciliation. A simulated death
 * (tests) records nothing, as a dead process would not.
 */
export function runInBackground<T>(
  operations: OperationRecorder,
  run: (onOperation: (id: string) => void) => Promise<T>,
  opts: { readyAt?: string; onError?: (err: unknown, opId: string) => void } = {},
): Promise<Background<T>> {
  const { store } = operations;
  return new Promise((resolve, reject) => {
    let opId: string | undefined;
    let answered = false;
    let unwatch: (() => void) | undefined;
    let settle!: (v: T | undefined) => void;
    const done = new Promise<T | undefined>((r) => { settle = r; });
    // Ready: begun, and at `readyAt` or past it (or held there). An operation
    // that ENDED before `readyAt` is a refusal: its rejection is the answer.
    const ready = (): boolean => {
      if (!opId) return false;
      if (!opts.readyAt) return true;
      const row = store.getOperation(opId);
      return !!row && (row.status === 'held' || (ACTIVE.includes(row.status) && stepReached(row.kind, row.step, opts.readyAt)));
    };
    const answerStarted = () => {
      if (answered || !opId) return;
      answered = true;
      unwatch?.();
      resolve({ started: true, opId, done });
    };
    const onOperation = (id: string) => {
      opId = id;
      if (ready()) answerStarted();
      else unwatch = watch(id, () => { if (ready()) answerStarted(); });
    };
    const work = trackedWork(() => run(onOperation));
    work.then(
      (value) => {
        settle(value);
        if (answered) return;
        answered = true;
        unwatch?.();
        resolve({ started: false, value });
      },
      (err) => {
        settle(undefined);
        if (!answered) {
          answered = true;
          unwatch?.();
          reject(err);
          return;
        }
        if (err instanceof SimulatedCrash) return;
        const row = opId ? store.getOperation(opId) : undefined;
        if (row && (row.status === 'running' || row.status === 'queued') && row.bootId === currentBootId()) {
          try { recordUnexpectedOperationError(operations, row, err); }
          catch (writeError) { opts.onError?.(writeError, row.id); return; }
        }
        opts.onError?.(err, opId!);
      },
    );
  });
}

/**
 * Held kinds a Delete goes through (HB-0980): an adopt held on a torn copy
 * has only the agent's own volume to put right, and a Delete removes it. Any
 * other hold still waits for its choice (a move's bot, a restore's archive).
 */
const DELETE_ENDS_HOLD: ReadonlySet<string> = new Set<OpKind>(['adopt-workspace']);
/** The agent's held operation a Delete may go through and ends, if it has one. */
export function holdDeleteEnds(op: Operation | undefined): Operation | undefined {
  return op?.status === 'held' && DELETE_ENDS_HOLD.has(op.kind) ? op : undefined;
}

/**
 * A rebuild or a setup a restart cut off, or one held with only Try again to
 * choose: what is left of it waits for the agent's machine, for ever when that
 * is gone. A Delete without that machine ends it, and only such a Delete
 * (agentRecords.ts remove, HB-2097).
 */
export function buildCutOff(op: Operation | undefined): Operation | undefined {
  if (op?.kind !== 'rebuild' && op?.kind !== 'provision') return undefined;
  return op.status === 'interrupted' || op.status === 'held' || (op.status === 'running' && op.bootId !== currentBootId()) ? op : undefined;
}

/**
 * A kind's choice or restart rule that ends with a start (an adopt's, HB-0980):
 * the agent is started as the Start button starts it (power.ts startStopped:
 * the rebuild it is owed is that start, its limits go on, its sleep mark
 * goes), once the agent's busy flag is let go (operationsResume.ts runs it).
 * The kind puts it on the record (oweStart) before it finishes the operation.
 * `notStarted`: the words for the owner when that start failed (the record
 * says so by itself).
 */
export interface StartAfter { startAfter: { notStarted(why: string): string } }

/**
 * A start owed once an operation is over (StartAfter): on its record from
 * before it is finished, with the boot it was owed in, and taken off it with
 * the Start's words after its outcome, in one write, once that Start has run
 * (settleOwedStart). A restart in between leaves it there, and the next boot
 * starts it (operationsResume.ts startsStillOwed).
 */
export function oweStart(store: Store, opId: string): void {
  const op = store.getOperation(opId);
  if (op) store.updateOperation(opId, { params: { ...op.params, startOwed: currentBootId() } });
}

/** The boot a start this operation still owes was owed in; undefined when it owes none. */
export function startOwedIn(op: Operation): string | undefined {
  const v = (op.params as { startOwed?: unknown } | undefined)?.startOwed;
  return typeof v === 'string' ? v : undefined;
}

/** Whether an operation is over (not queued, running, interrupted or held). */
export const isFinished = (op: Operation): boolean => !ACTIVE.includes(op.status);

/** The start it owed has run, or is no longer its to run: `words` after its outcome, and nothing owed. */
export function settleOwedStart(store: Pick<Store, 'getOperation' | 'updateOperation'>, opId: string, words?: string): void {
  const op = store.getOperation(opId);
  if (!op || startOwedIn(op) === undefined) return;
  const { startOwed: _paid, ...params } = op.params as Record<string, unknown>;
  store.updateOperation(opId, { params, ...(words ? { outcome: boundedOperationOutcome(`${op.outcome ?? ''} ${words}`.trim()) } : {}) });
  notify(opId);
}

/** Who started or stopped the agent since a start was owed on it, in the record's words. */
const TAKEN_OVER = {
  'owner-start': 'Its owner has started it since.',
  'owner-stop': 'Its owner has stopped it since, so it stays stopped.',
  'host-drain': 'Its machine has been drained since, so it stays stopped.',
  'budget-pause': 'Its budget has paused it since, so it stays stopped.',
} as const;

/**
 * Its owner's own Start or Stop, its machine's drain, or a budget's pause, since a start was owed
 * on the agent: the starts its operations still owe are not theirs to run any
 * more (a boot's pass runs in the background and may reach one minutes after
 * the owner stopped it on purpose), and each record says why.
 */
export function settleStartsOwedOn(store: Pick<Store, 'getOperation' | 'updateOperation' | 'operationsOwingStart' | 'clearAgentHold'>, agentId: string, by: keyof typeof TAKEN_OVER): void {
  for (const op of store.operationsOwingStart()) if (op.agentId === agentId) settleOwedStart(store, op.id, TAKEN_OVER[by]);
  // And a download a restart cut off (transfer.ts startCutOffDownloads, HB-1479).
  store.clearAgentHold(agentId, 'download-stop');
  store.clearAgentHold(agentId, 'ops-tools-restart');
}

/** Tests: a death at a named point (`#start-owed`: an owed start about to run), as the step hook dies at a step. */
export function atPointForTests(op: Operation | undefined, key: string): void {
  if (stepHook && op) stepHook(op, key);
}

/** The agent's operation that is not over, if any. */
export function activeOperation(store: Store, agentId: string): Operation | undefined {
  return store.activeOperationFor(agentId);
}

/**
 * Why a lifecycle action must wait: the agent's operation that is not over, in
 * the owner's words. Undefined when there is none.
 */
export function operationRefusal(store: Store, agentId: string): string | undefined {
  const op = store.activeOperationFor(agentId);
  return op && operationWords(op);
}

function displayOutcome(op: Operation): Operation['outcome'] {
  return op.kind === 'restore-snapshot' && op.params.labelMasked !== true && op.outcome
    ? redactSnapshotOutcome(op.outcome) : op.outcome;
}

export function operationWords(op: Operation): string {
  if (op.status === 'held') {
    return `${displayOutcome(op) ?? `${kindLabel(op.kind)} was interrupted.`} Choose what to do on its page first (Alerts).`;
  }
  const what = kindLabel(op.kind);
  if (op.status === 'interrupted' || (op.status === 'running' && op.bootId !== currentBootId())) {
    return `${what} was interrupted by a restart and is being put right — try again in a minute.`;
  }
  const info = stepInfo(op.kind, op.step);
  return `${what} is under way${info ? ` (step ${info.n} of ${info.of}: ${info.label})` : ''} — wait for it to finish.`;
}

/** The part of an operation the page and the CLI show. */
export function publicOperation(op: Operation | undefined, opts: { recovery?: boolean } = {}): Record<string, unknown> | undefined {
  if (!op) return undefined;
  const info = stepInfo(op.kind, op.step);
  const status = op.status === 'running' && op.bootId !== currentBootId() ? 'interrupted' : op.status;
  const titles = operationTitles(op.kind, op.params);
  const result = !ACTIVE.includes(op.status) ? operationResult(op) : undefined;
  return redactConsoleRecord({
    id: op.id,
    agentId: op.agentId,
    kind: op.kind,
    kindLabel: kindLabel(op.kind),
    /** "Moving to Laptop runner" — the Working on line, the CLI's progress. */
    title: titles.doing,
    /** "Moved to Laptop runner", "Move to Laptop runner failed" — the Activity row. */
    summary: operationSummary(op.kind, status, op.params),
    status,
    step: op.step,
    stepLabel: info?.label,
    stepN: info?.n,
    steps: info?.of ?? stepsOf(op.kind)?.length,
    outcome: displayOutcome(op),
    requestedAt: op.requestedAt,
    updatedAt: op.updatedAt,
    finishedAt: op.finishedAt,
    ...(result ? { result } : {}),
    ...(opts.recovery === false ? {} : { recovery: op.recovery ?? undefined }),
  });
}

/**
 * At boot, before anything else reads them: every `running` row from another
 * process was cut off. They become `interrupted` (still busy on disk) for
 * resumeOperations() to settle.
 */
export function markInterrupted(operations: OperationRecorder): Operation[] {
  const { store } = operations;
  const out: Operation[] = [];
  for (const op of store.operationsWithStatus(['running'])) {
    if (op.bootId === currentBootId()) continue;
    const row = store.updateOperation(op.id, { status: 'interrupted' })!;
    event(operations, row, 'op.interrupted', { step: op.step });
    out.push(row);
  }
  return out;
}

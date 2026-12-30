import { taskIntervalMs } from '../../domain/newTask.js';
import type { Agent } from '../../domain/types.js';
import type { RuntimeProvider } from '../../providers/provider.js';
import type { CronMarkStore } from '../../store/cronMarkStore.js';
import type { Store } from '../../store/store.js';
import { whileBusy } from '../coordination/busy.js';
import type { Trace } from '../coordination/trace.js';
import { CronSystemOwnedError, addCron, cronTargetFor, deleteCron, editCron, listCronRuns, listCrons, markCutOffQuietAdd, readCronStore, runCronNow, setCronEnabled, type Cron } from './crons.js';
import { retryPendingSchedules, type TemplateTasksStore } from './templateTasks.js';
import { onceName } from './taskNotes.js';
import { givenTimeZone } from './timezone.js';

/** An edit's write found the agent on another runtime than the one its task was read from (HB-0906). */
const REPLACED = Symbol('runtime replaced');

/** How long ticking "Tell me" may wait for the agent's machine to say what kind of task it is. */
const NOTE_LOOK_MS = 3_000;

/** A template task not added yet, and why (HB-0231). */
export interface WaitingTask { name: string; message: string; cron?: string; everyMs?: number; tz?: string; why: string | null }

/** A new task, as the route's schema read it. */
export interface NewTask {
  name: string;
  message: string;
  cron?: string;
  everyMinutes?: number;
  tz?: string;
  announce?: boolean;
  notify?: boolean;
  destination?: 'slack' | 'telegram';
}

/** What an edit changes (each field left out is kept). */
export interface TaskEdit { name?: string; message?: string; cron?: string; everyMinutes?: number; tz?: string }

/** A task is missing (404), conflicts with the requested change (409), or was refused by OpenClaw (502). */
export type ScheduleRefusal = { refused: 'not-found' | 'conflict' | 'failed'; error: string };

/**
 * One agent's scheduled tasks, as its Schedule tab and the CLI's `tasks`
 * change them (HB-0808). Every one is asked of a RUNNING agent that is not
 * busy: the route has checked both (`runningAgent`, `refuseAgentWork`) before it
 * calls. A change takes the agent's busy flag while it runs (`whileBusy`:
 * AgentBusyError when something else took it meanwhile), and is thrown on to
 * the route, as CronSystemOwnedError is for OpenClaw's own tasks.
 */
export interface ScheduledTasks {
  /** Its tasks, the template tasks still waiting, the ones told on the owner's phone, and whether a note can reach them. Throws when the tasks cannot be read. */
  list(agent: Agent): Promise<{ crons: Cron[]; waiting: WaitingTask[]; notes: string[]; noteReach: boolean; slackNotes?: string[]; slackReach?: boolean }>;
  /** The template tasks still waiting, tried again now; what still waits. */
  retryWaiting(agent: Agent): Promise<{ waiting: WaitingTask[] }>;
  /** A new task, pointed where its results go. Its id, the zone it was made in, and whether it is told on the phone. */
  add(agent: Agent, task: NewTask): Promise<ScheduleRefusal | { id?: string; tz?: string; noted: boolean }>;
  /** Told on the owner's phone when it runs, or not (HB-0537): Hatchabot's own setting; the task is not touched. */
  setNote(agent: Agent, jobId: string, on: boolean | 'slack'): Promise<void>;
  /**
   * A task changed in place, and switched on or off with it (`turn`), its
   * note kept once the rest took (`notify`, HB-0559).
   */
  edit(agent: Agent, jobId: string, change: TaskEdit, turn?: boolean, notify?: boolean | 'slack'): Promise<ScheduleRefusal | { ok: true; edited: boolean; enabled?: boolean }>;
  /** On or off, and its note kept once that took. False when OpenClaw would not. */
  setEnabled(agent: Agent, jobId: string, enabled: boolean, notify?: boolean | 'slack'): Promise<boolean>;
  /** Run it now; its output goes the task's own way. False when OpenClaw would not. */
  runNow(agent: Agent, jobId: string): Promise<boolean>;
  /** Its recent runs. Throws when they cannot be read. */
  runs(agent: Agent, jobId: string, limit: number): ReturnType<typeof listCronRuns>;
  /** Deleted, and its note forgotten. False when OpenClaw would not. */
  remove(agent: Agent, jobId: string): Promise<boolean>;
}

/**
 * What the tasks take of the store: a task's phone note and quiet mark
 * (`store.cronMarks`), whether the agent has a TZ of its own (its
 * Environment's names), and what the template tasks still waiting take
 * (TemplateTasksStore: those tasks, the agent, and where a task's results
 * go); nothing else of Store (test/cronMarkStore.test.ts holds the type).
 */
export type TasksStore = { cronMarks: Pick<CronMarkStore, 'cronNotes' | 'setCronNote' | 'setCronNoteOnce' | 'addQuietedCron' | 'forgetAdoptFingerprint'> } & Pick<Store, 'listAgentEnv'> & TemplateTasksStore;

export interface ScheduledTasksDeps {
  store: TasksStore;
  providerFor: (hostId: string) => RuntimeProvider;
  trace: Trace;
  /** Whether a task's note can reach its owner through their Hatchabot agent on the selected app. Older callers ask about Telegram. */
  noteReach: (ownerId: string, kind?: 'telegram' | 'slack') => boolean;
}

// Crons live in the agent's own OpenClaw gateway store on its durable volume
// (they survive rebuilds like MEMORY.md). We drive them through the
// in-container `openclaw cron` CLI — never the store directly — exactly as
// sessions/pairing do. The gateway must be up, so every route needs RUNNING.
export function createScheduledTasks(deps: ScheduledTasksDeps): ScheduledTasks {
  const { store, providerFor, trace } = deps;

  /** Template tasks not added yet, and why (HB-0231): the Tasks list shows them. */
  const waitingTasks = (agentId: string) => store.getPendingSchedules(agentId).map((t) => ({
    name: t.name, message: t.message, cron: t.cron, everyMs: t.everyMs, tz: t.tz, why: t.why ?? null,
  }));

  const keepNoteOf = (agent: Agent, jobId: string, on: boolean | 'slack', job?: Cron) => {
    store.cronMarks.setCronNote(agent.id, jobId, on, Date.now());
    if (on && job) store.cronMarks.setCronNoteOnce(agent.id, jobId, onceName(job));
    trace(agent.id)('cron.note_set', { id: jobId, on: !!on, ...(on === 'slack' ? { destination: on } : {}) });
  };
  // Whether it is a one-time task is read now, not at the next quick pass: one
  // due before that is gone by then (HB-2120). The note is kept either way.
  const setNote = async (agent: Agent, jobId: string, on: boolean | 'slack') => {
    keepNoteOf(agent, jobId, on);
    if (!on) return;
    const job = (await readCronStore(providerFor(agent.hostId), agent.runtimeRef!, agent.slug, { timeoutMs: NOTE_LOOK_MS }))?.jobs.find((j) => j.id === jobId);
    if (job) store.cronMarks.setCronNoteOnce(agent.id, jobId, onceName(job));
  };

  return {
    list: async (agent) => {
      const crons = await listCrons(providerFor(agent.hostId), agent.runtimeRef!, agent.slug);
      const notes = store.cronMarks.cronNotes(agent.id);
      return { crons, waiting: waitingTasks(agent.id), notes: notes.map(n => n.jobId),
        noteReach: deps.noteReach(agent.ownerId), slackReach: deps.noteReach(agent.ownerId, 'slack'),
        slackNotes: notes.filter(n => n.destination === 'slack').map(n => n.jobId) };
    },

    // Template tasks still waiting (a gateway that refused them at setup): try
    // again now, rather than at the next start, wake or rebuild (HB-0231).
    retryWaiting: async (agent) => {
      await retryPendingSchedules({ store, provider: providerFor(agent.hostId) }, agent.id, trace(agent.id));
      return { waiting: waitingTasks(agent.id) };
    },

    // The missing verb (audit backlog: "no interface creates a cron"): a
    // definition can DESCRIBE a schedule, but only a real gateway cron fires.
    add: async (agent, task) => {
      // On a cron expression, with no zone given: made in the agents' zone,
      // and the answer says which. With none it runs by the container's
      // clock, which a zone set later reaches only at a rebuild (HB-2193);
      // it still does on an agent whose owner gave it a TZ of its own.
      const tz = task.tz || (task.cron ? givenTimeZone(store, agent.id) : undefined);
      const out = await whileBusy(agent.id, 'task-add', () => addCron(providerFor(agent.hostId), agent.runtimeRef!, agent.slug, {
        name: task.name,
        message: task.message,
        cron: task.cron,
        everyMs: task.everyMinutes ? taskIntervalMs(task.everyMinutes) : undefined,
        tz,
        // The owner's chat, or — an agent in no chat app — its console
        // conversation. With neither (older OpenClaw, owner's id unknown) the
        // task is quiet and its runs are read with `tasks … runs`.
        announce: task.announce !== false,
        deliverTo: cronTargetFor(store, agent),
      }));
      if (!out.ok) {
        // Sent quiet for want of a recipient and cut off (a timeout, no
        // answer), it may have landed, unmarked and reaching no one for good:
        // looked for at once, and marked if there (HB-1660). Still "failed".
        if (out.quieted) {
          await markCutOffQuietAdd(store, providerFor(agent.hostId), agent.runtimeRef!, agent.slug, agent.id, {
            name: task.name, message: task.message, cron: task.cron, everyMs: task.everyMinutes ? taskIntervalMs(task.everyMinutes) : undefined, tz,
          });
        }
        return { refused: 'failed', error: out.error };
      }
      // Quiet only until the owner can be reached: the repair pass points it at them then.
      if (out.quieted && out.id) store.cronMarks.addQuietedCron(agent.id, out.id, new Date().toISOString());
      trace(agent.id)('cron.created', { name: task.name, cron: task.cron, everyMinutes: task.everyMinutes });
      // Told on the phone when it runs (HB-0537): only with the new task's id to keep it under.
      const noted = task.notify === true && !!out.id;
      if (noted) store.cronMarks.setCronNote(agent.id, out.id!, task.destination === 'slack' ? 'slack' : true, Date.now());
      return { id: out.id, tz, noted };
    },

    setNote,

    // An edit patches only what changed: re-creating the task gave it the
    // owner's chat as its recipient, so one bound to a member's chat or a group
    // started posting to the owner instead.
    edit: async (agent, jobId, fields, turn, notify) => {
      // Kept once the rest of the request took, not before: an edit refused
      // or failed still turned the note on or off (HB-0559).
      const keepNote = () => {
        if (notify === undefined) return;
        keepNoteOf(agent, jobId, notify, job);
      };
      const provider = providerFor(agent.hostId);
      // Only a task of this agent's, and only one that carries a message:
      // a --message on a shell-command task would turn it into a prompt.
      const job = (await listCrons(provider, agent.runtimeRef!, agent.slug).catch(() => undefined))?.find((c) => c.id === jobId);
      if (!job) return { refused: 'not-found', error: 'That task no longer exists.' };
      if (job.system) return { refused: 'conflict', error: new CronSystemOwnedError().userMessage };
      if (job.payloadKind === 'command') return { refused: 'conflict', error: 'Shell-command tasks are edited by asking the agent.' };
      // A blank zone clears the task's own zone (HB-0366); on a task with
      // none it changes nothing, and a request with nothing else is done.
      const tz = fields.tz === '' && !job.scheduleTz ? undefined : fields.tz;
      const change = {
        name: fields.name,
        message: fields.message,
        cron: fields.cron,
        everyMs: fields.everyMinutes ? taskIntervalMs(fields.everyMinutes) : undefined,
        tz,
      };
      const edited = Object.values(change).some((v) => v !== undefined);
      // Each write goes to the runtime the task was read from, and only while
      // that is still the agent's. A move to another machine or a restore
      // from a copy holds the busy flag while it gives the agent another
      // runtime, so one that finished during the list read is seen here, once
      // the flag is ours: the write went to the retired runtime instead
      // (HB-0906). A rebuild in place keeps its runtime's name, and its tasks
      // are on the volume: the write goes to it as before.
      const onTheRuntimeRead = <T>(write: () => Promise<T>) => whileBusy(agent.id, 'task-edit', async (): Promise<T | typeof REPLACED> => {
        const now = store.getAgent(agent.id);
        return now && now.hostId === agent.hostId && now.runtimeRef === agent.runtimeRef ? write() : REPLACED;
      });
      const replaced: ScheduleRefusal = { refused: 'conflict', error: 'The agent was moved to another machine or replaced from a copy while its tasks were being read, so nothing was changed. Open its tasks again and make the change once more.' };
      // The edit took and stays, whatever then happens to the switch: its note goes with it.
      let editTook = false;
      try {
        if (edited) {
          const out = await onTheRuntimeRead(() => editCron(provider, agent.runtimeRef!, job.id, change, job));
          if (out === REPLACED) return replaced;
          if (!out.ok) return { refused: 'failed', error: out.error };
          editTook = true;
          trace(agent.id)('cron.edited', { id: job.id, name: fields.name ?? job.name, fields: Object.keys(fields) });
        }
        if (turn === undefined) { keepNote(); return { ok: true, edited }; }
        const switched = await onTheRuntimeRead(() => setCronEnabled(provider, agent.runtimeRef!, job.id, turn));
        if (switched === REPLACED && !editTook) return replaced;
        if (switched !== true) {
          if (editTook) keepNote();
          return { refused: 'failed', error: `The task ${edited ? 'was changed, but ' : ''}couldn't be ${turn ? 'enabled' : 'disabled'} — try that again.` };
        }
        keepNote();
        return { ok: true, edited, enabled: turn };
      } catch (err) {
        // Busy by then, or the switch threw: the edit still took.
        if (editTook) keepNote();
        throw err;
      }
    },

    setEnabled: async (agent, jobId, enabled, notify) => {
      const ok = await whileBusy(agent.id, 'task-enable', () =>
        setCronEnabled(providerFor(agent.hostId), agent.runtimeRef!, jobId, enabled),
      );
      if (!ok) return false;
      if (notify !== undefined) await setNote(agent, jobId, notify);
      return true;
    },

    // Fire a task now ("test fire"). Its output is delivered the task's own way
    // (e.g. a Telegram announce), so this only reports that it was triggered.
    runNow: (agent, jobId) => whileBusy(agent.id, 'task-run', () =>
      runCronNow(providerFor(agent.hostId), agent.runtimeRef!, jobId),
    ),

    // A task's recent runs — what it produced, whether it arrived. The list
    // says when a task last ran; only this says what it did.
    runs: (agent, jobId, limit) => listCronRuns(providerFor(agent.hostId), agent.runtimeRef!, jobId, limit),

    remove: async (agent, jobId) => {
      const ok = await whileBusy(agent.id, 'task-remove', () =>
        deleteCron(providerFor(agent.hostId), agent.runtimeRef!, jobId),
      );
      if (ok) {
        store.cronMarks.setCronNote(agent.id, jobId, false, 0);
        store.cronMarks.forgetAdoptFingerprint(agent.id, jobId);
      }
      return ok;
    },
  };
}

import { channelMediaLimitKey, configKeys } from '../../openclaw/compatibility.js';
import { servicePass, type AppShutdown } from '../../util/appShutdown.js';
import type { ChannelKindForFiles } from '../../domain/filesLimit.js';
import type { Agent } from '../../domain/types.js';
import type { OpsPush } from '../../ops/push.js';
import type { RuntimeProvider } from '../../providers/provider.js';
import type { CronMarkStore } from '../../store/cronMarkStore.js';
import type { Store } from '../../store/store.js';
import { agentWorkRefusal } from '../coordination/agentWork.js';
import type { Trace } from '../coordination/trace.js';
import { CRON_QUICK_CHECK_MS, CronTaskUnknownError, legacyTaskFingerprint, cronTargetFor, listCronRuns, listCrons, readCronStore, retargetDue, retargetImplicitCrons, type AttachedBots, type Cron, type CronRun, type CronTargetStore } from './crons.js';
import { CHANNEL_ACCOUNT } from '../../openclaw/configWriter.js';
import { commandOwnersFor } from '../members/commandOwners.js';
import { agentTimeZone } from './timezone.js';
import { ONCE_HISTORY_MS, dueTaskNotes, onceName, taskNoteText, usedUpRun, type TaskNoteSetting } from './taskNotes.js';
import { underWay } from '../../util/queues.js';

/**
 * The passes over every running agent's tasks (HB-0808): the full pass after
 * a start and daily (`retargetCronSweep`), and the quick one every
 * CRON_QUICK_CHECK_MS (`quickCronRetarget`), which also tells the owner of
 * each finished run they asked about (`noteFinishedTasks`). Each starts on a
 * timer of its own, off in tests (`sweepsOn`); `stop()` ends them. Both are
 * safe off a timer: a database or gateway that fails is tried next time.
 */
export interface TaskSweeps {
  retargetCronSweep(): Promise<void>;
  quickCronRetarget(): Promise<void>;
  stop(): void;
}

/**
 * What the passes take of the store: the quiet marks and phone notes
 * (`store.cronMarks`), and of Store the running agents, their machines, their
 * chat apps and the owner's ids there (where a task's results go, and who
 * its command owner is), and the adopts still waiting; nothing else of Store
 * (test/cronMarkStore.test.ts holds the type).
 */
export type SweepsStore = {
  cronMarks: Pick<CronMarkStore, 'quietedCrons' | 'addQuietedCron' | 'setQuietedCrons' | 'cronNotes' | 'agentsWithCronNotes' | 'forgetCronNote' | 'markCronNoted' | 'setCronNoteOnce' | 'markCronNoteGone' | 'rememberAdoptFingerprint' | 'adoptFingerprints' | 'forgetAdoptFingerprint'>;
} & Pick<Store, 'listAllActiveAgents' | 'getAgent' | 'getHost' | 'listAdoptPending'> & CronTargetStore;

export interface TaskSweepsDeps {
  shutdown?: AppShutdown;
  store: SweepsStore;
  providerFor: (hostId: string) => RuntimeProvider;
  trace: Trace;
  /** Sends task notes through the Hatchabot agent's bot with its own budget (TASK_NOTES_PER_HOUR). */
  taskNotePush: Pick<OpsPush, 'waiting'>;
  /** This Hatchabot's address for a link in the note, if available. */
  appUrl: () => string | undefined;
  /** The per-app file ceiling written to one of the agent's chat apps (the full pass backfills it). */
  applyFilesCap: (a: Agent, kind: ChannelKindForFiles) => Promise<{ applied: number }>;
  /** The quick pass first tries adopts still waiting for their agent's gateway. */
  finishDeferredAdopts: () => Promise<void>;
  /** A line to the server's log for a pass that failed. */
  warn: (detail: Record<string, unknown>, msg: string) => void;
  /** Start the sweeps' timers. Tests can leave them off. */
  sweepsOn: boolean;
}

export function createTaskSweeps(deps: TaskSweepsDeps): TaskSweeps {
  const { store, providerFor, trace, taskNotePush, applyFilesCap, finishDeferredAdopts, warn } = deps;

  /**
   * The chat apps an agent is in now, and its bot on each: a task naming
   * another app is re-pointed (HB-0401), and one naming another bot drops it
   * (HB-2141). Not while tasks are still being adopted: the next try compares
   * recipients to tell what was already brought over, and would add it twice.
   */
  const attachedApps = (agentId: string): AttachedBots | undefined => (store.listAdoptPending().some((r) => r.agentId === agentId) ? undefined
    : Object.fromEntries(store.listChannelsForAgent(agentId).map((c) => [c.kind, c.kind === 'telegram' ? c.accountId : CHANNEL_ACCOUNT])));
  /** A slow schedule read may outlive an ownership, runtime or runner change. */
  const cronReadContext = (a: Agent) => {
    const provider = providerFor(a.hostId);
    const hostKey = () => {
      const h = store.getHost(a.hostId);
      return JSON.stringify([h?.ownerId, h?.provider, h?.kind, h?.settings]);
    };
    const host = hostKey();
    const current = () => {
      try {
        const now = store.getAgent(a.id);
        return !!now && now.ownerId === a.ownerId && now.hostId === a.hostId && now.slug === a.slug
          && now.runtimeRef === a.runtimeRef && now.state === 'RUNNING' && !agentWorkRefusal(a.id)
          && hostKey() === host && providerFor(a.hostId) === provider;
      } catch { return false; }
    };
    return { provider, current };
  };
  /** One agent's tasks with no recipient pointed where its results go (crons.ts retargetImplicitCrons). */
  const retargetAgentCrons = async (a: Agent & { runtimeRef: string }, why: 'sweep' | 'quick') => {
    const context = cronReadContext(a);
    if (!context.current()) return;
    const held = store.cronMarks.quietedCrons(a.id);
    const target = cronTargetFor(store, a), attached = attachedApps(a.id);
    const destination = JSON.stringify([target, attached]);
    const current = () => context.current() && JSON.stringify([cronTargetFor(store, a), attachedApps(a.id)]) === destination;
    // A task about to be made quiet is remembered first (HB-1086): a pass
    // cut off after the write (the owner's first message changed where
    // results go, or a restart) used to forget it, and it stayed quiet.
    const marked: string[] = [];
    const willQuiet = (jobId: string) => { marked.push(jobId); store.cronMarks.addQuietedCron(a.id, jobId, new Date().toISOString()); };
    const prior = store.cronMarks.adoptFingerprints(a.id);
    const forgetMissing = (jobs: Cron[]) => {
      const live = new Set(jobs.map((j) => j.id));
      for (const id of prior.keys()) if (!live.has(id)) store.cronMarks.forgetAdoptFingerprint(a.id, id);
    };
    const remember = (job: Cron) => store.cronMarks.rememberAdoptFingerprint(a.id, job.id, legacyTaskFingerprint(job));
    const r = await retargetImplicitCrons(context.provider, a.runtimeRef, a.slug, target, held, attached, current, willQuiet, remember, forgetMissing);
    if (!current()) return;
    if (held.length || r.held.length || marked.length) store.cronMarks.setQuietedCrons(a.id, r.held, new Date().toISOString(), [...held, ...marked]);
    if (r.changed || r.failed) trace(a.id)('cron.retargeted', { changed: r.changed, failed: r.failed, ...(r.held.length ? { waiting: r.held.length } : {}), ...(why === 'quick' ? { quick: true } : {}) });
  };
  /**
   * Scheduled tasks that announce to no one in particular get the owner's chat
   * as their recipient, or the console conversation of an agent in no chat app
   * (quiet when neither is possible): OpenClaw 2026.9 refuses implicit
   * delivery, so they ran daily and reached nobody.
   * Agents create such tasks themselves too, so this runs after each start and
   * then daily, one agent at a time (promise review, 2026-09-29). The same pass
   * keeps the command owner and the per-app file ceilings in each config.
   */
  const retargetCronSweep = async () => {
    // Off a timer: a database that fails here must not end the process.
    let agents: Agent[];
    try { agents = store.listAllActiveAgents(); }
    catch (err) { warn({ err: String(err) }, 'cron.sweep_failed'); return; }
    for (const a of agents) {
      if (a.state !== 'RUNNING' || !a.runtimeRef || agentWorkRefusal(a.id)) continue;
      let context: ReturnType<typeof cronReadContext>;
      try { context = cronReadContext(a); } catch { continue; }
      try {
        await retargetAgentCrons(a as Agent & { runtimeRef: string }, 'sweep');
      } catch { /* its gateway is not answering: next time */ }
      if (!context.current()) continue;
      // The owner is OpenClaw's command owner, live (hot-reloaded): an agent
      // built before this left the key empty, and the next person approved
      // would have become the owner (2026-09-29).
      try {
        const read = await context.provider.execShell(a.runtimeRef,
          `node -e 'const c=JSON.parse(require("fs").readFileSync("/home/node/.openclaw/openclaw.json","utf8"));process.stdout.write(JSON.stringify(c?.${configKeys.commandOwners.replaceAll('.', '?.')}||[]))'`);
        if (!context.current()) continue;
        const want = JSON.stringify(commandOwnersFor(store, a));
        if (read.code === 0 && read.stdout.trim() !== want) {
          const set = await context.provider.exec(a.runtimeRef, ['config', 'set', configKeys.commandOwners, want, '--strict-json']);
          if (!context.current()) continue;
          trace(a.id)('owner.command_owner_set', { ok: set.code === 0, had: (JSON.parse(read.stdout || '[]') as unknown[]).length });
        }
      } catch { /* next time */ }
      // Its time zone, live (timezone.ts): agents built before it, or after the
      // setting changed, ran on the container's UTC (2026-10-07).
      try {
        if (!context.current()) continue;
        const read = await context.provider.execShell(a.runtimeRef,
          `node -e 'const c=JSON.parse(require("fs").readFileSync("/home/node/.openclaw/openclaw.json","utf8"));process.stdout.write(String(c.${configKeys.timeZone.replaceAll('.', '?.')}||""))'`);
        if (!context.current()) continue;
        const want = agentTimeZone();
        if (read.code === 0 && read.stdout.trim() !== want) {
          const set = await context.provider.exec(a.runtimeRef, ['config', 'set', configKeys.timeZone, want]);
          if (!context.current()) continue;
          trace(a.id)('timezone.set', { ok: set.code === 0, was: read.stdout.trim() || null, now: want });
        }
      } catch { /* next time */ }
      // The per-app file ceiling reached OpenClaw only at a build or when
      // changed, so agents built before it ran with OpenClaw's own 100 MB
      // (32 of 35 Telegram agents on the Spark, 2026-09-30). Set it on any app
      // whose config section lacks it — once: afterwards the key is there.
      try {
        if (!context.current()) continue;
        const kinds = [...new Set(store.listChannelsForAgent(a.id).map((c) => c.kind))]
          .filter((k): k is ChannelKindForFiles => k === 'telegram' || k === 'discord' || k === 'slack');
        if (kinds.length) {
          const args = kinds.map(kind => `${channelMediaLimitKey(kind)} ${kind}`).join(' ');
          const read = await context.provider.execShell(a.runtimeRef,
            `node -e 'const c=JSON.parse(require("fs").readFileSync("/home/node/.openclaw/openclaw.json","utf8"));
              const missing = [];
              for (let i = 1; i < process.argv.length; i += 2) {
                const path = process.argv[i].split(".");
                const field = path.pop();
                const parent = path.reduce((value, key) => value?.[key], c);
                if (parent && typeof parent === "object" && parent[field] === undefined) missing.push(process.argv[i + 1]);
              }
              process.stdout.write(JSON.stringify(missing))' ${args}`);
          if (!context.current()) continue;
          const missing = read.code === 0 ? (JSON.parse(read.stdout || '[]') as ChannelKindForFiles[]).filter((k) => kinds.includes(k)) : [];
          for (const kind of missing) {
            if (!context.current()) break;
            const { applied } = await applyFilesCap(a, kind);
            trace(a.id)('files.cap_backfilled', { kind, ok: applied > 0 });
          }
        }
      } catch { /* next time */ }
    }
  };
  /**
   * Tell the owner, on their phone, of each finished run of a task they asked
   * about (HB-0537, taskNotes.ts), from the quick pass's read of the store.
   * Each run is marked told before the note goes, so a slow or failed send
   * never tells it twice; the notes have their own hourly budget. `readAt`:
   * when the read of `jobs` began; a note turned on since is not forgotten
   * for a task that read could not have held. A one-time task is gone once it
   * has run: its history says whether it ran or was deleted (HB-2120).
   */
  const noteFinishedTasks = async (a: Agent, jobs: Cron[], current: () => boolean, readAt: number) => {
    if (!current()) return;
    const settings = store.cronMarks.cronNotes(a.id);
    if (!settings.length) return;
    const { due, seen, gone } = dueTaskNotes(settings, jobs);
    for (const id of gone) store.cronMarks.forgetCronNote(a.id, id, readAt);
    for (const s of settings) {
      const job = jobs.find((j) => j.id === s.jobId);
      if (job && (onceName(job) !== s.once || s.goneAtMs !== undefined)) store.cronMarks.setCronNoteOnce(a.id, s.jobId, onceName(job));
    }
    const goneOnce = settings.filter((s) => s.once !== undefined && s.sinceMs < readAt && !jobs.some((j) => j.id === s.jobId));
    const answered: string[] = [];
    for (const s of goneOnce) {
      const ran = await onceRuns(a, s, !jobs.length);
      if (!current()) return;
      if (ran) {
        const run = usedUpRun(s, ran);
        if (run) due.push(run);
        answered.push(s.jobId);
      } else if (readAt - (s.goneAtMs ?? readAt) > ONCE_HISTORY_MS) {
        warn({ agent: a.id, task: s.jobId }, 'cron.note_run_unknown');
        answered.push(s.jobId);
      } else store.cronMarks.markCronNoteGone(a.id, s.jobId, readAt);
    }
    const dueIds = new Set(due.map((d) => d.jobId));
    const sinceOf = (jobId: string) => settings.find((s) => s.jobId === jobId)!.sinceMs;
    for (const s of seen) if (!dueIds.has(s.jobId)) store.cronMarks.markCronNoted(a.id, s.jobId, s.runMs, sinceOf(s.jobId));
    const base = deps.appUrl();
    for (const d of due) {
      if (!current()) return;
      const setting = settings.find(s => s.jobId === d.jobId)!;
      const sinceMs = setting.sinceMs;
      // The claim is one statement: it marks the run told only while the note
      // is the one read here and no one has marked this run (or a later one).
      // Once claimed, a second look only asks that the note is still that one.
      let claimed = false;
      const beforeSend = () => {
        if (!current()) return false;
        if (claimed) return store.cronMarks.cronNotes(a.id).some((s) => s.jobId === d.jobId && s.sinceMs === sinceMs);
        claimed = store.cronMarks.markCronNoted(a.id, d.jobId, d.runAtMs, sinceMs);
        return claimed;
      };
      const { headline, tail } = taskNoteText({
        agent: a.name, task: d.name, status: d.status, runAtMs: d.runAtMs, now: Date.now(),
        ...(base ? { link: `${base}/#console=${encodeURIComponent(a.slug)}` } : {}),
      });
      const told = await taskNotePush.waiting(a.ownerId, headline, undefined, { note: true, tail, beforeSend, destination: setting.destination ?? 'telegram' }).catch(() => false);
      if (!current()) return;
      // No destination or budget: still consumed as before, but only if the
      // same owner and setting remain after asynchronous delivery preparation.
      if (!claimed && !beforeSend()) continue;
      trace(a.id)('cron.noted', { task: d.name, status: d.status, told });
    }
    // Last: a restart before this finds the run already marked, and tells it no second time.
    for (const id of answered) store.cronMarks.forgetCronNote(a.id, id, readAt);
  };
  /**
   * The runs of a one-time task gone from the task store; undefined when they
   * cannot be told now. An empty store (`empty`) is not taken at its word: with
   * no run either, the gateway's own list has to say the task is gone. Nor is
   * OpenClaw 2026.9's "not found" at the first look (`goneAtMs`): it says so
   * too while the run that used the task up is still being written down.
   */
  const onceRuns = async (a: Agent, { jobId, goneAtMs }: TaskNoteSetting, empty: boolean): Promise<CronRun[] | undefined> => {
    try {
      const provider = providerFor(a.hostId);
      const runs = await listCronRuns(provider, a.runtimeRef!, jobId).catch((err) => {
        if (err instanceof CronTaskUnknownError && goneAtMs !== undefined) return [];
        throw err;
      });
      if (empty && !runs.length && (await listCrons(provider, a.runtimeRef!, a.slug)).some((j) => j.id === jobId)) return undefined;
      return runs;
    } catch { return undefined; }
  };
  /**
   * The quick check between full passes, every CRON_QUICK_CHECK_MS: a task an
   * agent made in its chat (an 8am summary asked for in the web chat at
   * night) fired before the next daily pass re-pointed it, and its result
   * reached no one (2026-10-12). Per running agent it reads the task store
   * once (readCronStore, ~65 ms) and starts the CLI only when a task needs
   * changing. Tasks a pass could not change are not tried again until they
   * change: the signature of what was due is kept per agent. It first gives
   * the adopts still waiting for their agent their turn (finishDeferredAdopts).
   */
  const quickTried = new Map<string, string>();
  const quickRunning = underWay();
  const quickCronRetarget = async () => {
    const pass = quickRunning.tryEnter();
    if (!pass) return;
    try {
      try { await finishDeferredAdopts(); } catch { /* next time */ }
      let agents: Agent[];
      let noting: Set<string>;
      try { agents = store.listAllActiveAgents(); noting = store.cronMarks.agentsWithCronNotes(); }
      catch (err) { warn({ err: String(err) }, 'cron.sweep_failed'); return; }
      for (const a of agents) {
        if (a.state !== 'RUNNING' || !a.runtimeRef || agentWorkRefusal(a.id)) { quickTried.delete(a.id); continue; }
        try {
          // One read of its task store serves both: the runs to tell, and the tasks to re-point.
          const context = cronReadContext(a);
          const readAt = Date.now();
          const read = await readCronStore(context.provider, a.runtimeRef, a.slug);
          if (!context.current()) { quickTried.delete(a.id); continue; }
          if (read && noting.has(a.id)) {
            try { await noteFinishedTasks(a, read.jobs, context.current, readAt); }
            catch (err) { warn({ agent: a.id, err: String(err) }, 'cron.note_failed'); }
          }
          if (!context.current()) { quickTried.delete(a.id); continue; }
          const due = read && retargetDue(read, cronTargetFor(store, a), store.cronMarks.quietedCrons(a.id), attachedApps(a.id));
          if (!due?.ids.length) { quickTried.delete(a.id); continue; }
          if (quickTried.get(a.id) === due.sig) continue;
          quickTried.set(a.id, due.sig);
          await retargetAgentCrons(a as Agent & { runtimeRef: string }, 'quick');
        } catch { /* its gateway is not answering: next time */ }
      }
    } finally {
      pass();
    }
  };

  // The full pass three minutes after the start and then daily; the quick
  // pass every CRON_QUICK_CHECK_MS. Off in tests, as they always were.
  const timeouts: ReturnType<typeof setTimeout>[] = [];
  const intervals: ReturnType<typeof setInterval>[] = [];
  if (deps.sweepsOn) {
    timeouts.push(setTimeout(servicePass(deps.shutdown, () => retargetCronSweep()), 3 * 60_000).unref());
    intervals.push(setInterval(servicePass(deps.shutdown, () => retargetCronSweep()), 24 * 3_600_000).unref());
    intervals.push(setInterval(servicePass(deps.shutdown, () => quickCronRetarget()), CRON_QUICK_CHECK_MS).unref());
  }

  return {
    retargetCronSweep,
    quickCronRetarget,
    stop: () => {
      for (const t of timeouts) clearTimeout(t);
      for (const t of intervals) clearInterval(t);
    },
  };
}

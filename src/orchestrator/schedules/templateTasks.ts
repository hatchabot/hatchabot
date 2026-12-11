/**
 * A template's scheduled tasks (HB-0231): declarations parked at import, or
 * for the manager's morning check, added to the agent's gateway once it runs:
 * by setup, by each rebuild, at a start or wake once its gateway answers, and
 * by the Tasks list's Try again. Each one still parked keeps why. (HB-1620:
 * this was in lifecycle/provision.ts.)
 */
import type { CronMarkStore } from '../../store/cronMarkStore.js';
import type { Store } from '../../store/store.js';
import { AgentBusyError, freedWithin, OWED_BUSY_WAIT_MS, OWED_BUSY_WAITS, whileBusy } from '../coordination/busy.js';
import { addCron, cronTargetFor, listCrons, markFoundQuiet, sameSchedule, type Cron, type CronTargetStore } from './crons.js';
import type { Agent } from '../../domain/types.js';
import type { RuntimeProvider } from '../../providers/provider.js';

/**
 * What a template's tasks take of the store: the tasks parked for the agent,
 * the agent, where a task's results go (cronTargetFor), and the quiet mark of
 * one added quiet (`store.cronMarks`); nothing else of Store
 * (test/cronMarkStore.test.ts holds the type).
 */
export type TemplateTasksStore = { cronMarks: Pick<CronMarkStore, 'addQuietedCron'> }
  & Pick<Store, 'getPendingSchedules' | 'setPendingSchedules' | 'getAgent'> & CronTargetStore;

/**
 * Template-carried schedules: declarations parked at import (or for the
 * manager's morning check) become real gateway crons once the gateway exists.
 * Best-effort per job; only the ones that failed stay parked, each with why,
 * for the next provision or rebuild. A rebuild retries them too: setup had
 * already moved the agent to RUNNING, so a task one gateway hiccup refused at
 * setup stayed parked for good (audit #017). So do a start, a wake and the
 * Tasks list's "Try again" (retryPendingSchedules, HB-0231).
 */
export async function applyPendingSchedules(
  deps: { store: TemplateTasksStore; provider: RuntimeProvider },
  agent: Agent,
  runtimeRef: string,
  log: (event: string, detail: Record<string, unknown>) => void,
): Promise<void> {
  const { store, provider } = deps;
  const agentId = agent.id;
  const pendingSchedules = store.getPendingSchedules(agentId);
  if (!pendingSchedules.length) return;
  // Idempotent by NAME: crons live on the durable volume, so a retry after
  // a partial failure must skip the ones that already landed — a bare
  // re-add duplicated every success on each subsequent provision, and the
  // duplicates fired forever (10th audit). Instead of the all-or-keep
  // batch, each applied (or already-present) entry is dropped from the
  // parked list individually; only genuine failures stay parked.
  // A listing that fails is not an empty list: adding then duplicated a
  // task whose earlier add landed but whose answer was lost. They stay
  // parked for the next provision instead (A50, 2026-10-22).
  const listed = await listCrons(provider, runtimeRef, agent.slug).catch((err) => {
    log('schedule.list_failed', { agentId, error: String((err as Error)?.message ?? err).slice(0, 200) });
    return undefined;
  });
  const stillPending: typeof pendingSchedules = listed ? []
    : pendingSchedules.map((sch) => ({ ...sch, why: 'its list of tasks could not be read, so it was not added (it may be there already)' }));
  // A template may carry two tasks of one name (an export keeps the names
  // the agent had). The ones of this import already added, or waiting still,
  // are not "another task" for one of their name: the first added, the
  // second refused once, it was parked as a clash for good (HB-0962).
  // Each parked task keeps the ones of its name that landed (`beside`).
  type Declared = { message: string; cron?: string; everyMs?: number; tz?: string };
  const declared = (d: Declared): Declared => ({ message: d.message, ...(d.cron ? { cron: d.cron } : {}), ...(d.everyMs ? { everyMs: d.everyMs } : {}), ...(d.tz ? { tz: d.tz } : {}) });
  const landed: Array<Declared & { name: string }> = pendingSchedules.flatMap((s) => (s.beside ?? []).map((b) => ({ ...declared(b), name: s.name })));
  const ofThisImport = (c: Cron, sch: { name: string }): boolean =>
    [...pendingSchedules, ...landed].some((d) => d !== sch && d.name === sch.name && sameSchedule(c, d));
  for (const parkedSch of listed ? pendingSchedules : []) {
    // Landed already only when the task of that name is this one: another
    // task that happens to have the name (an hourly "Morning" of the owner's
    // own) made this one count as added, and it was dropped (HB-0290). Such
    // a clash stays parked, with why, for the owner to settle.
    const { sentQuiet, ...sch } = parkedSch;
    const named = (listed ?? []).filter((c) => !c.system && c.name === sch.name);
    const there = named.filter((c) => sameSchedule(c, sch));
    if (there.length) {
      // Found again after an add sent quiet for want of a recipient whose
      // answer was cut off (`sentQuiet`): never marked, it reached no one for
      // good, as the repair pass leaves an unmarked quiet task alone; marked
      // now (HB-1660). Only then: one quiet otherwise may be quiet on purpose.
      if (sentQuiet) markFoundQuiet(store, agentId, there);
      landed.push({ ...declared(sch), name: sch.name });
      log('schedule.already_present', { agentId, name: sch.name });
      continue;
    }
    // Not there: `sentQuiet` goes, as that add did not land.
    if (named.some((c) => !ofThisImport(c, sch))) {
      stillPending.push({ ...sch, why: NAME_TAKEN_WHY });
      log('schedule.name_taken', { agentId, name: sch.name });
      continue;
    }
    const out = await addCron(provider, runtimeRef, agent.slug, {
      name: sch.name, message: sch.message, cron: sch.cron, everyMs: sch.everyMs, tz: sch.tz,
      // Quiet in the template, quiet here; unsaid (older templates) announces.
      announce: sch.announce !== false,
      deliverTo: cronTargetFor(store, agent),
    }).catch(() => ({ ok: false as const, error: EXEC_FAILED }));
    if (!out.ok) {
      const error = String((out as { error?: unknown }).error ?? 'refused');
      // A call that timed out or never reached the agent is not its answer:
      // recorded as the call that failed, and still owed (waitsForItsOwner).
      // As a refusal ("docker exec timed out"), the boot left it for its owner (HB-1409 review).
      const cut = out as { cutOff?: true; quieted?: true };
      const said = cut.cutOff ? EXEC_FAILED : error;
      // Sent quiet and cut off, it may be there: the retry marks it if found (HB-1660).
      stillPending.push({ ...sch, why: `${REFUSED_WHY}${said.slice(0, 200)}`, ...(cut.cutOff && cut.quieted ? { sentQuiet: true as const } : {}) });
      log('schedule.apply_failed', { agentId, name: sch.name, error });
    } else {
      if (out.quieted && out.id) store.cronMarks.addQuietedCron(agentId, out.id, new Date().toISOString());
      landed.push({ ...declared(sch), name: sch.name });
      log('schedule.applied', { agentId, name: sch.name });
    }
  }
  const parked = stillPending.map((sch) => {
    const { beside: _old, ...rest } = sch;
    const beside = [...new Map(landed.filter((d) => d.name === sch.name).map((d) => [JSON.stringify(declared(d)), declared(d)])).values()];
    return beside.length ? { ...rest, beside } : rest;
  });
  store.setPendingSchedules(agentId, parked.length ? parked : null);
}

/** Why a template task is parked when another task has its name: its owner settles it (HB-0290, HB-0962). */
export const NAME_TAKEN_WHY = 'another task already has this name (with another schedule or message), so it was not added: rename or remove that one, then Try again';

const REFUSED_WHY = 'the agent refused it: ';

/** The call to add it never came back (its container did not answer), which `why` writes as a refusal. */
const EXEC_FAILED = 'exec failed';

/**
 * Whether a parked template task waits for its owner rather than for the
 * agent: a clash with a task of its name (HB-0833 review), or one the agent
 * answered with a refusal (HB-1409). A start, a wake, a rebuild and Try again
 * still try them; the boot does not owe them to an agent it finds running,
 * which tried each again at every restart, though nothing had changed. One
 * the agent never answered for (its call failed, timed out or never reached
 * it; its list could not be read) is still owed.
 */
export function waitsForItsOwner(why: string | undefined): boolean {
  return why === NAME_TAKEN_WHY || (!!why?.startsWith(REFUSED_WHY) && why !== REFUSED_WHY + EXEC_FAILED);
}

/**
 * Parked template tasks, tried again now (HB-0231): the agent must be RUNNING,
 * and the agent's lock is taken so a rebuild (which tries them itself) is
 * never doubled. Throws AgentBusyError when something else holds the agent.
 * Returns the tasks still waiting.
 */
export async function retryPendingSchedules(
  deps: { store: TemplateTasksStore; provider: RuntimeProvider },
  agentId: string,
  log: (event: string, detail: Record<string, unknown>) => void = () => {},
): Promise<ReturnType<TemplateTasksStore['getPendingSchedules']>> {
  const { store } = deps;
  if (!store.getPendingSchedules(agentId).length) return [];
  return whileBusy(agentId, 'template-tasks', async () => {
    const a = store.getAgent(agentId);
    if (a?.state === 'RUNNING' && a.runtimeRef) await applyPendingSchedules(deps, a, a.runtimeRef, log);
    return store.getPendingSchedules(agentId);
  });
}

/**
 * The same once a started or woken agent's gateway answers: until then only
 * a rebuild retried them, and an agent that is only ever started kept a
 * task it was given waiting for good (HB-0231). Best-effort. A busy agent
 * is waited for, a few times (OWED_BUSY_WAITS), and tried again: what held
 * it was as often the boot's other work for it (its AGENTS.md sync) as a
 * rebuild, which adds them itself, and the tasks were left for the next
 * start (HB-0834 review). That wait goes on in the background: this
 * settles once the agent has been tried, so a caller that waits for it (the
 * boot's pass, six agents at a time) is not held for an agent that is busy.
 */
export async function retryPendingSchedulesWhenUp(
  /** `stop`: shutdown has begun; a wait for a busy agent ends, and nothing is tried after it. */
  deps: { store: TemplateTasksStore; provider: RuntimeProvider } & { stop?: AbortSignal },
  agentId: string,
  log: (event: string, detail: Record<string, unknown>) => void = () => {},
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  attempts = 24,
  busyWaits = 0,
): Promise<void> {
  const { store, provider } = deps;
  for (let i = 0; i < attempts && store.getPendingSchedules(agentId).length; i++) {
    const a = store.getAgent(agentId);
    if (a?.state !== 'RUNNING' || !a.runtimeRef) return;
    const st = await provider.status(a.runtimeRef).catch(() => undefined);
    if (st?.phase === 'running' && st.healthy) {
      const busy = await retryPendingSchedules(deps, agentId, log).then(() => false, (err) => {
        if (err instanceof AgentBusyError) return true;
        log('schedule.retry_failed', { agentId, error: String((err as Error)?.message ?? err).slice(0, 200) });
        return false;
      });
      if (busy && busyWaits < OWED_BUSY_WAITS) {
        void freedWithin(agentId, OWED_BUSY_WAIT_MS, deps.stop)
          .then((freed) => (freed && !deps.stop?.aborted ? retryPendingSchedulesWhenUp(deps, agentId, log, sleep, attempts - i, busyWaits + 1) : undefined))
          .catch(() => undefined);
      }
      return;
    }
    if (st?.phase === 'stopped' || st?.phase === 'error') return;
    await sleep(5000);
  }
}

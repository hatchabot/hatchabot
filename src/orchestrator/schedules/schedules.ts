import { createTaskSweeps, type TaskSweeps, type TaskSweepsDeps } from './sweeps.js';
import { createScheduledTasks, type ScheduledTasks, type ScheduledTasksDeps } from './tasks.js';
import { createCronTriggers, type CronTriggers, type CronTriggersDeps } from './triggers.js';

export type { ScheduleRefusal } from './tasks.js';

/**
 * The schedules service (HB-0808): an
 * agent's scheduled tasks, which live in its own OpenClaw gateway and are
 * driven through its `openclaw cron` CLI (crons.ts). Three parts:
 *
 *  - `tasks` (tasks.ts): the Schedule tab's list, a new task, an edit, on
 *    or off, run now, its runs, delete, the template tasks still waiting, and
 *    a task told on the owner's phone when it runs;
 *  - `sweeps` (sweeps.ts): the passes that point tasks with no recipient
 *    where their results go, keep each config's command owner, time zone and
 *    file ceilings, and tell the owner of a finished run they asked about
 *    (taskNotes.ts, beside this), with their three timers;
 *  - `triggers` (triggers.ts): the permission to run event-triggered tasks,
 *    written to the running agent.
 *
 * Built once per process (`registerRoutes` in src/api/routes.ts) and handed
 * to the route file on the shared context (`ctx.schedules`); PATCH
 * /v1/agents/:id, still in the registry, calls `triggers`. `stop()` ends the
 * sweeps' timers. Nothing here knows about HTTP: who may ask, whether the
 * agent is running and free, and the words of an answer are the route
 * file's (src/api/data/scheduleRoutes.ts). A template's tasks parked at import
 * are templateTasks.ts's (`applyPendingSchedules`); `tasks` only lists them and
 * tries them again.
 */
export interface Schedules {
  tasks: ScheduledTasks;
  sweeps: TaskSweeps;
  triggers: CronTriggers;
  stop(): void;
}

/** The three services' inputs. Looking up a runtime provider with `providerFor` throws on an unknown host. */
export type SchedulesDeps = TaskSweepsDeps & ScheduledTasksDeps & CronTriggersDeps;

export function createSchedules(deps: SchedulesDeps): Schedules {
  const sweeps = createTaskSweeps(deps);
  return {
    tasks: createScheduledTasks(deps),
    sweeps,
    triggers: createCronTriggers(deps),
    stop: () => sweeps.stop(),
  };
}

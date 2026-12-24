import { z } from 'zod';

export const TASK_INTERVAL_MINUTES = { minimum: 0.25, maximum: 60 * 24 * 30 } as const;

export function taskIntervalMs(minutes: number): number {
  return Math.round(minutes * 60_000);
}

/**
 * Interval → the CLI's duration syntax, seconds-accurate. Rounding to whole
 * minutes turned a 20s interval into `--every 0m`, which the gateway rejects —
 * making that schedule a permanent failure (10th audit). Mirrors
 * cronImport.ts's msToDuration semantics.
 */
export function msToEvery(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s % 3600 === 0) return `${s / 3600}h`;
  if (s % 60 === 0) return `${s / 60}m`;
  return `${s}s`;
}

/** POST /v1/agents/:id/crons: a new task, on a cron expression or every so many minutes. */
export const NewTask = z
  .object({
    name: z.string().trim().min(1).max(80),
    message: z.string().trim().min(1).max(4000),
    // Any length: nine at least refused @daily and the other short nicknames
    // the gateway runs (HB-1018). Its shape is the gateway's to judge, as
    // before: it answers at once, in its own words.
    cron: z.string().trim().min(1).max(64).optional(),
    everyMinutes: z.number().min(TASK_INTERVAL_MINUTES.minimum).max(TASK_INTERVAL_MINUTES.maximum).optional(), // 15s floor; 1.5 = every 90s
    tz: z.string().trim().max(64).optional(),
    announce: z.boolean().optional(),
    notify: z.boolean().optional(),
    destination: z.enum(['slack', 'telegram']).optional(),
  })
  .refine((b) => !!b.cron !== !!b.everyMinutes, { message: 'give exactly one of cron / everyMinutes' });

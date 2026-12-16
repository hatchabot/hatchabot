import type { AppShutdown } from './appShutdown.js';

/** How one wait asks again: after `firstMs`, then twice as long each time, up to `maxMs` apart. */
export interface BackoffWait {
  firstMs?: number;
  maxMs?: number;
  /**
   * Keep the process alive while it waits: a ref'd timer, cleared when the
   * wait ends and by a stop with the app's other timers. A start that waits
   * has nothing else holding it open (it has not listened; SQLite is
   * synchronous; the signal handlers and the sleeps are unref'd): with no
   * ref'd handle Node ended it with exit 13 at the first sleep, and systemd
   * started it again every 3 s (HB-1720's second review).
   */
  holding?: boolean;
  /** Called once, before the first sleep: the line that says it waits. */
  waiting?: () => void;
}

/**
 * Ask `attempt` until it says it is done or `owner` stops, however long that
 * takes: at once, then after each sleep (1 s, then twice as long each time,
 * up to 10 s apart, unless `wait` says otherwise). The rules the boot's waits
 * for Docker share, kept in one place (HB-1725): the sign-in's loopback trust
 * (signInGuards.ts `readUntilKnown`, HB-1720) and the ops door's
 * (opsServer.ts `openWhenReadable`, HB-1718). `attempt` is given the number
 * of sleeps so far, and may answer at once (a boolean) or later; one that
 * throws ends the wait with its error. `done`: false when the app stopped
 * first; `waits`: how many times it slept.
 */
export async function waitWithBackoff(
  owner: AppShutdown | undefined,
  attempt: (waits: number) => boolean | Promise<boolean>,
  wait: BackoffWait = {},
): Promise<{ done: boolean; waits: number }> {
  const firstMs = wait.firstMs ?? 1000, maxMs = wait.maxMs ?? 10_000;
  const hold = wait.holding && owner ? owner.timer(setInterval(() => {}, 60_000)) : undefined;
  let waits = 0;
  try {
    while (!owner?.stopping) {
      // An answer given at once is taken at once: the line that says it waits comes before anything else does.
      const said = attempt(waits);
      if (typeof said === 'boolean' ? said : await said) return { done: true, waits };
      if (owner?.stopping) break;
      if (!waits) wait.waiting?.();
      const ms = Math.min(maxMs, firstMs * 2 ** Math.min(waits, 30));
      waits++;
      await (owner ? owner.sleep(ms) : new Promise<void>((resolve) => { setTimeout(resolve, ms).unref(); }));
    }
    return { done: false, waits };
  } finally {
    if (hold) owner!.clearTimer(hold);
  }
}

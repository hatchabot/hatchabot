import { onTestFinished, vi } from 'vitest';

/**
 * Date runs from noon UTC on the 15th of the real month (02:00 on the 16th in
 * the tests' zone, vitest.config.ts: the middle of the month in both), going on
 * from there as a clock does. Timers stay real, and the real Date is back when
 * the test ends.
 *
 * For a test that works out "this month" or "today" and then asks code that
 * works it out again: on the real clock the two disagree when the month ends
 * in between, as HB-1610's did when the same month was read in two zones
 * (HB-1631). Call it in the test, or in a helper the test calls; a second
 * call in the same test leaves the clock running.
 */
export function midMonthClock(): void {
  if (vi.isFakeTimers()) return;
  const real = new Date();
  vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true, now: Date.UTC(real.getUTCFullYear(), real.getUTCMonth(), 15, 12) });
  onTestFinished(() => { vi.useRealTimers(); });
}

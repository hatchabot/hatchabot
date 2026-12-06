/**
 * Waits for what a test needs to have happened, and fails saying what that
 * was when it does not happen (HB-1631).
 *
 * `ok` is asked at once, then every `every` ms; its first truthy answer is
 * returned. At `ms` (20 s by default, inside the tests' 30 s) it throws
 * "gave up after … waiting for <what>". A local wait that returned quietly at
 * its limit left the test to fail later on something else (an `expect` of a
 * value it never read, a file not there yet) or, worse, to pass on what was
 * merely late: a machine at load 40 to 130 stretches any wait.
 *
 * The clock and the timer are the real ones, taken when this file loads, so a
 * test on faked timers (vi.useFakeTimers) can wait here for what its real
 * processes or sockets do; what waits on the faked clock itself needs
 * vi.advanceTimersByTimeAsync instead.
 */
const realNow = Date.now;
const realSetTimeout = globalThis.setTimeout;

export async function until<T>(what: string, ok: () => T | Promise<T>, { ms = 20_000, every = 10 }: { ms?: number; every?: number } = {}): Promise<T> {
  const end = realNow() + ms;
  for (;;) {
    const v = await ok();
    if (v) return v;
    if (realNow() >= end) throw new Error(`gave up after ${ms} ms waiting for ${what}`);
    await new Promise((r) => realSetTimeout(r, every));
  }
}

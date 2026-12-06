/**
 * How long `fn` takes in CPU time, milliseconds: what a speed check (a regex
 * that must not backtrack, a parse that must stay linear) is about. The wall
 * clock is the wrong measure on a machine at load 40 to 80, where the test's
 * process waits its turn for a core: test/problemReport.test.ts's masking took
 * 333 ms of wall clock against its 250 ms budget for far less work (HB-1160).
 *
 * The best of up to three runs, stopping at the first under `budget`: a
 * garbage collection that lands in one run is not the code's cost, and a slow
 * algorithm is slow every time. process.cpuUsage counts the whole process, so
 * the work fn sets off on V8's helper threads counts too.
 */
export function cpuMs(fn: () => unknown, budget = 0): number {
  let best = Infinity;
  for (let i = 0; i < 3 && !(best < budget); i++) {
    const before = process.cpuUsage();
    fn();
    const spent = process.cpuUsage(before);
    best = Math.min(best, (spent.user + spent.system) / 1000);
  }
  return best;
}

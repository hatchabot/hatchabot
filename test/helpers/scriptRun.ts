/**
 * A test's run of a script, bounded (HB-1631). spawnSync holds the test's
 * thread, so the test's own timeout cannot end a run that hangs: with no
 * `timeout` of its own, one held the worker for good, and with one, it came
 * back as a bare exit code ("expected 143 to be 0", "expected null to be 0")
 * that did not say what had not ended. Give spawnSync `timeout: ms`, and pass
 * its result here: a run that was cut off, or could not start, fails naming
 * the script and its bound, with what it had printed.
 */
export function bounded<T extends { error?: Error; stdout: string; stderr: string }>(what: string, ms: number, r: T): T {
  if (r.error) throw new Error(`${what} did not end within ${ms / 1000} s, or could not start (${r.error.message}):\n${r.stdout ?? ''}${r.stderr ?? ''}`);
  return r;
}

/**
 * A valid zone in the capitals a container needs. Intl takes any, but a
 * container's TZ names a file, where they count: with "america/toronto" its
 * shell, and its tasks with no zone of their own, ran on UTC (HB-2198). A
 * zone's other name, typed as it is written, stays ("Asia/Kolkata"); with a
 * word of it in the wrong capitals ("Asia/Ho_chi_minh") it becomes Intl's.
 */
export function spelledZone(tz: string): string {
  const name = new Intl.DateTimeFormat('en-US', { timeZone: tz }).resolvedOptions().timeZone; // Intl's one name for all of a zone's
  const asWritten = !/(^|[/_-])[a-z]/.test(tz) && (!tz.includes('/') || /[a-z]/.test(tz));
  return asWritten && name.toLowerCase() !== tz.toLowerCase() ? tz : name;
}

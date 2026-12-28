/**
 * A moment by this machine's clock, for a person at its terminal:
 * "2026-12-28 20:30", with its `seconds` and its `zone` ("EST") when asked.
 * An ISO stamp cut to that shape is UTC's: another hour, in the evening
 * another day, and nothing says so (HB-2195). What is no moment is given back.
 */
export function localTime(at: string | number, show: { seconds?: boolean; zone?: boolean } = {}): string {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return String(at);
  const zone = show.zone ? new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' }).formatToParts(d).find((p) => p.type === 'timeZoneName')?.value : undefined;
  const two = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}${show.seconds ? `:${two(d.getSeconds())}` : ''}${zone ? ` ${zone}` : ''}`;
}

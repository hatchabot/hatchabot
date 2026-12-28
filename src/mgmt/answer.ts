/**
 * A read tool's answer as the management agent is given it (src/api/ops/mgmtChat.ts): whole
 * while it fits, else with its longest texts and lists shortened, by whole lines and whole
 * rows, and `cut`, its first field, saying what is there of how many.
 *
 * It was the first 12,000 characters of the JSON, with nothing said (HB-2144): a log lost its
 * newest lines, a list its last rows, and a file its end, which the change the agent proposed
 * from it then took out of the file for good.
 */

/** What one answer may take: the agent's model is sent it again on every later turn. */
export const ANSWER_CHARS = 12_000;
/** A base build's log is long and asked for again while it runs. */
const ROOM: Record<string, number> = { get_base_build: 4_000 };
/** Kept free for what `cut` says. */
const NOTE_CHARS = 500;
/**
 * The longest SOUL.md or AGENTS.md update_definition takes, and so what read_agent_file gives
 * whole. A longer one is given in part, and is not replaced from here (Broker, update_definition).
 */
export const DEFINITION_CHARS = 24_000;

const count = (n: number) => n.toLocaleString('en-US');
const sizeOf = (v: unknown): number => (JSON.stringify(v) ?? '').length;
/** A log is read for what happened last: it keeps its end. Everything else keeps its beginning. */
const isLog = (field: string) => /^logs?$/.test(field);

/** The most each of `sizes` may take so that together they fit `room`: what the short ones leave goes to the long ones. */
function share(sizes: number[], room: number): number {
  const sorted = [...sizes].sort((a, b) => a - b);
  let left = room;
  for (const [i, s] of sorted.entries()) {
    if (s * (sorted.length - i) > left) return Math.max(0, Math.floor(left / (sorted.length - i)));
    left -= s;
  }
  return Infinity;
}

/** The first characters (or the last) of a text that fit, never half of a pair such as an emoji. */
function fitChars(text: string, room: number, end: boolean): string {
  const take = (n: number) => (end ? text.slice(text.length - n).replace(/^[\udc00-\udfff]/, '') : text.slice(0, n).replace(/[\ud800-\udbff]$/, ''));
  let n = Math.min(text.length, Math.max(0, room));
  while (n > 0 && sizeOf(take(n)) > room) n = Math.floor(n * 0.9);
  return take(n);
}

/** As many whole lines as fit, from the start or the end; its characters where one line alone would leave much of the room empty. */
function fitText(text: string, room: number, end: boolean, whole = false): { text: string; lines: number; note: string } {
  const lines = text.split('\n');
  const from = end ? [...lines].reverse() : lines;
  let kept = 0, used = 2;
  for (; kept < from.length; kept++) {
    const size = sizeOf(from[kept]!); // its quotes stand for the line break, two characters in JSON
    if (used + size > room) break;
    used += size;
  }
  const side = end ? 'last' : 'first';
  if (kept === 0 || (!whole && used < room / 2)) {
    const part = fitChars(text, room, end);
    return { text: part, lines: 0, note: `the ${side} ${count(part.length)} of ${count(text.length)} characters` };
  }
  return {
    text: (end ? lines.slice(lines.length - kept) : lines.slice(0, kept)).join('\n'),
    lines: kept, note: `the ${side} ${count(kept)} of ${count(lines.length)} lines`,
  };
}

/** The value, shortened to about `room` characters of JSON; what was left out goes to `notes`. */
function fit(value: unknown, room: number, at: string, field: string, notes: string[]): unknown {
  if (sizeOf(value) <= room) return value;
  if (typeof value === 'string') {
    // Part of a link is no link, and the agent would hand it on.
    if (/^https?:\/\/\S+$/.test(value)) { notes.push(`${at}: a link of ${count(value.length)} characters, too long for this answer`); return ''; }
    const r = fitText(value, room, isLog(field));
    notes.push(`${at}: ${r.note}`);
    return r.text;
  }
  const rows = (all: unknown[], extra: (i: number) => number) => {
    let kept = 0;
    for (let used = 2; kept < all.length; kept++) {
      used += sizeOf(all[kept]) + extra(kept);
      if (used > room) break;
    }
    if (kept < all.length && all.length > 1) notes.push(`${at || 'fields'}: the first ${count(Math.max(1, kept))} of ${count(all.length)}`);
    return kept;
  };
  if (Array.isArray(value)) {
    const kept = rows(value, () => 1);
    return kept ? value.slice(0, kept) : [fit(value[0], room - 2, `${at}[0]`, '', notes)];
  }
  if (!value || typeof value !== 'object') return value;
  const fields = Object.entries(value).filter(([, v]) => v !== undefined);
  const names = fields.reduce((n, [k]) => n + sizeOf(k) + 2, 2);
  const each = share(fields.map(([, v]) => sizeOf(v)), room - names);
  // So many fields that none has room for a value: they are the rows of a list.
  if (each < 100 && fields.length > 20) return Object.fromEntries(fields.slice(0, rows(fields.map(([, v]) => v), (i) => sizeOf(fields[i]![0]) + 2)));
  return Object.fromEntries(fields.map(([k, v]) => [k, fit(v, each, at ? `${at}.${k}` : k, k, notes)]));
}

/** The answer to `tool`, as text: `data` as JSON, whole or shortened with `cut` saying how. */
export function answerText(tool: string, data: unknown): string {
  const whole = JSON.stringify(data) ?? 'null';
  if (tool === 'read_agent_file') {
    const file = data as { content?: unknown } | null;
    if (typeof file?.content !== 'string' || file.content.length <= DEFINITION_CHARS) return whole;
    const part = fitText(file.content, DEFINITION_CHARS, false);
    return JSON.stringify({
      cut: `content: the first ${count(part.text.length)} of ${count(file.content.length)} characters. Too long to replace from here (update_definition): the rest would be lost. The owner can change it in Hatchabot, in its settings under Personality.`,
      ...file, content: part.text,
    });
  }
  const room = ROOM[tool] ?? ANSWER_CHARS;
  if (whole.length <= room) return whole;
  if (tool === 'read_source') {
    // Its numbered lines: `to` is the last one that is there, and the rest is one more question away. Or a folder's names.
    const src = data as { from: number; to: number; text: string };
    let part = fitText(src.text, room - NOTE_CHARS, false, true);
    const long = part.lines === 0;
    if (long) part = fitText(src.text.split('\n', 1)[0]!, room - NOTE_CHARS, false);
    const to = src.from + Math.max(1, part.lines) - 1;
    const folder = !src.text.startsWith(`${src.from}\t`); // its names, which `from` does not go on through
    return JSON.stringify({
      cut: folder ? `the first ${count(to)} of the ${count(src.to)} names in this folder`
        : `${long ? `line ${to} alone, ${part.note}` : `lines ${src.from} to ${to}`} of the lines ${src.from} to ${src.to} asked for; ask again from ${to + 1} for the rest`,
      ...src, to, text: part.text,
    });
  }
  const notes: string[] = [];
  const body = data && typeof data === 'object' && !Array.isArray(data) ? data : { [tool === 'get_logs' ? 'log' : 'rows']: data };
  const short = fit(body, room - NOTE_CHARS, '', '', notes) as { rows?: unknown; omitted?: unknown };
  // A list that counts what its own limit left out counts these too.
  const all = (body as { rows?: unknown }).rows;
  if (typeof short.omitted === 'number' && Array.isArray(all) && Array.isArray(short.rows)) short.omitted += all.length - short.rows.length;
  return JSON.stringify({ cut: notes.join('; '), ...short });
}

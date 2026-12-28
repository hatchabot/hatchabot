/**
 * The loop lines of an agent's gateway log (tokenHealth.ts): a chat-app
 * message that stalled past OpenClaw's handler limit and is retried, one that
 * was dead-lettered, a compaction that failed, a manual compaction starting.
 * Read on the usage pass's existing log read (localDockerProvider.modelCallLog
 * keeps these lines beside the model calls); only the kind, the event id and
 * the time are kept. Formats from OpenClaw 2026.9.6 (ingress-drain,
 * compaction-diagnostics).
 */

export type LoopMarkKind = 'stall' | 'retry' | 'deadletter' | 'compactFail' | 'compactStart';
export interface LoopMark { kind: LoopMarkKind; key: string; at: string; ms?: number; channel?: string }

/**
 * Each of `pieces` (patterns with the g flag) after the one before it; undefined when one is not there. Any program in
 * an agent's container can write a line of its log, so no piece has a wildcard: what stands between two is stepped over
 * once. One pattern with `.*` there started again from every place its first piece stood, and a line of 20 KB held the
 * whole server for more than a second (HB-2160).
 */
export function inOrder(line: string, pieces: RegExp[]): RegExpExecArray[] | undefined {
  const found: RegExpExecArray[] = [];
  let from = 0;
  for (const piece of pieces) {
    piece.lastIndex = from;
    const at = piece.exec(line);
    if (!at) return undefined;
    found.push(at);
    from = piece.lastIndex;
  }
  return found;
}

const STALL = [/stalled for event (\S+) on lane /g, / after (\d+)ms; applying retry policy \(handler-timeout\)/g];
const KEEP = [/spooled update (\S+) failed; keeping for retry/g];
const REFUSED = [/spooled update (\S+) failed with non-retryable/g, /dead-lettered/g];
const GAVE_UP = [/spooled update (\S+) on lane /g, / reached retry limit/g, /dead-lettered/g];
const COMPACT_FAIL = [/context-engine compaction failed|Auto-compaction failed|Context overflow recovery failed|CLI (?:transcript|native harness) compaction failed/g];
const COMPACT_END = [/compaction-diag\] end /g, /outcome=fail/g];
const COMPACT_START = [/compaction-diag\] start /g, /trigger=manual/g];
const CHANNEL = /\[(telegram|slack|discord|line|whatsapp|signal|imessage|matrix|msteams|googlechat)\]/i;
const KEPT = [[/applying retry policy \(handler-timeout\)|keeping for retry|dead-lettered|compaction failed|Context overflow recovery failed/g], COMPACT_END, COMPACT_START];
/** Whether the provider's log read keeps the line besides the model calls (localDockerProvider.modelCallLog). */
export const isLoopLine = (line: string): boolean => KEPT.some((pieces) => inOrder(line, pieces));

/** Loop lines in a `docker logs --timestamps` read: kind, the event they are about, when. No other text is kept. */
export function parseLoopLines(text: string): LoopMark[] {
  const out: LoopMark[] = [];
  for (const line of text.split('\n')) {
    if (!isLoopLine(line)) continue;
    const ts = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s/.exec(line);
    if (!ts || Number.isNaN(Date.parse(ts[1]!))) continue;
    const at = new Date(ts[1]!).toISOString();
    const channel = CHANNEL.exec(line)?.[1]?.toLowerCase();
    const id = (s: string) => s.replace(/[.;,]$/, '').replace(/^0+(?=\d)/, '').slice(0, 40);
    let m: RegExpExecArray[] | undefined;
    if ((m = inOrder(line, STALL))) out.push({ kind: 'stall', key: id(m[0]![1]!), at, ms: Number(m[1]![1]), ...(channel ? { channel } : {}) });
    else if ((m = inOrder(line, REFUSED) ?? inOrder(line, GAVE_UP))) out.push({ kind: 'deadletter', key: id(m[0]![1]!), at, ...(channel ? { channel } : {}) });
    else if ((m = inOrder(line, KEEP))) out.push({ kind: 'retry', key: id(m[0]![1]!), at, ...(channel ? { channel } : {}) });
    else if (inOrder(line, COMPACT_START)) out.push({ kind: 'compactStart', key: '', at });
    else if (inOrder(line, COMPACT_FAIL) || inOrder(line, COMPACT_END)) out.push({ kind: 'compactFail', key: '', at });
  }
  return out;
}

import type { WindowModelStats } from '../../src/orchestrator/usage/usage.js';
/** What the in-container usage reader would print for these calls (orchestrator/usage/usage.ts). */
export interface FakeCall { model?: string; input?: number; output?: number; cacheRead?: number; cacheWrite?: number; session?: string; at?: number }
export function fakeUsage(calls: FakeCall[]): { models: Record<string, { calls: number; input: number; output: number; cacheRead: number; cacheWrite: number; sessions: number }>; sessions: number; first: number; last: number } {
  const models: Record<string, { calls: number; input: number; output: number; cacheRead: number; cacheWrite: number; s: Set<string> }> = {};
  const sessions = new Set<string>(); let first = Infinity, last = 0;
  for (const c of calls) {
    const m = models[c.model ?? 'claude-opus-4-8'] ??= { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, s: new Set() };
    m.calls++; m.input += c.input ?? 0; m.output += c.output ?? 0; m.cacheRead += c.cacheRead ?? 0; m.cacheWrite += c.cacheWrite ?? 0;
    const sid = c.session ?? 's1'; m.s.add(sid); sessions.add(sid);
    if (c.at !== undefined) { first = Math.min(first, c.at); last = Math.max(last, c.at); }
  }
  const out: Record<string, { calls: number; input: number; output: number; cacheRead: number; cacheWrite: number; sessions: number }> = {};
  for (const [k, m] of Object.entries(models)) out[k] = { calls: m.calls, input: m.input, output: m.output, cacheRead: m.cacheRead, cacheWrite: m.cacheWrite, sessions: m.s.size };
  return { models: out, sessions: sessions.size, first: first === Infinity ? 0 : first, last };
}
/** A total of `n` tokens as one call's input (for counter-style tests), or as the input of `calls` calls (a reading's 5-minute slots count no more calls than its totals). */
export const totalOf = (n: number, at = 0, calls = 1) => {
  const u = fakeUsage([{ input: n, at }]);
  u.models['claude-opus-4-8']!.calls = calls;
  return u;
};
/** One model's 30 days as the reader prints them (WindowModelStats): every count it writes, each none but `o`'s. */
export function fakeWindowModel(o: Partial<WindowModelStats> = {}): WindowModelStats {
  return {
    calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, toolUseCalls: 0, turns: 0, toolTurns: 0, toolCalls: 0, failedTurns: 0, failed7d: 0, first: 0, last: 0, ctxP50: 0, ctxP90: 0, h: {},
    ...o,
    err: { malformedToolCall: 0, providerError: 0, rateLimited: 0, aborted: 0, truncated: 0, toolFailed: 0, retried: 0, ...o.err },
  };
}

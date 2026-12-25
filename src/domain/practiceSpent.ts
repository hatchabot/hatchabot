/**
 * What a practice run spent on one model (HB-0933): its calls and their four
 * parts, and `refused`: the calls its source refused (a rate limit), which
 * answered nothing, so they are in no other count (HB-1497).
 *
 * The run reads it (src/orchestrator/skills/skillTrials.ts, `spentOf`) and
 * the practice usage records it (src/orchestrator/usage/practiceUsage.ts,
 * `recordPracticeUsage`): a type of its own so neither folder imports the
 * other for it (HB-1620: it was in skillTrials.ts).
 */
export interface PracticeSpent {
  model: string; calls: number; input: number; output: number; cacheRead: number; cacheWrite: number; refused?: number;
  /**
   * Of `cacheWrite`, the writes to the one-hour cache, where the run's
   * transcript said (OpenClaw's `cacheWrite1h`), priced at its rate as an
   * agent's own calls are (modelOptions.ts CACHE_WRITE_1H, HB-1984); none
   * said, every write at the 5-minute cache's.
   */
  cacheWrite1h?: number;
  /** The part of its four its long calls carried (over 100,000 prompt tokens, modelOptions.ts LONG_PROMPT_TOKENS), priced apart (HB-1922), and its one-hour writes. */
  long?: { input: number; output: number; cacheRead: number; cacheWrite: number; cacheWrite1h?: number };
}

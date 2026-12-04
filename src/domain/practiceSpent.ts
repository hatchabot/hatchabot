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
export interface PracticeSpent { model: string; calls: number; input: number; output: number; cacheRead: number; cacheWrite: number; refused?: number }

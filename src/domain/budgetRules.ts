/**
 * What a budget may be: the dollars it takes, what it does at its limit, and
 * how the machine settings for new agents' budget and step alarm are read.
 * Pure, so the budgets (usage) and the machine settings that show and set
 * those defaults check one rule without importing each other (HB-1620: they
 * were in src/orchestrator/usage/budgets.ts).
 */

/** Below this a budget makes no sense (and a typo of $0.5 would pause at once). */
export const MIN_BUDGET = 1;
export const MAX_BUDGET = 100_000;

/** A budget owns refusal settlement for requests with this prefix, including after restart. */
export const CHEAPER_ASK = 'budget-cheaper:';

export type AtLimit = 'warn' | 'pause' | 'cheaper';

/** HATCHABOT_NEW_AGENT_ALERT_EVERY: "25" (dollars); off/empty = none. */
export function parseStep(raw: string | undefined): number | undefined {
  const m = /^\s*\$?\s*(\d+(?:\.\d{1,2})?)\s*$/.exec(raw ?? '');
  const n = m ? Number(m[1]) : NaN;
  return n >= MIN_BUDGET && n <= MAX_BUDGET ? n : undefined;
}

/** HATCHABOT_NEW_AGENT_BUDGET: "50", "50 pause", "50 cheaper"; off/empty = none. */
export function parseNewAgentBudget(raw: string | undefined): { usd: number; atLimit: AtLimit } | undefined {
  const m = /^\s*\$?\s*(\d+(?:\.\d{1,2})?)\s*(warn|pause|cheaper)?\s*$/i.exec(raw ?? '');
  if (!m) return undefined;
  const usd = Number(m[1]);
  if (!(usd >= MIN_BUDGET && usd <= MAX_BUDGET)) return undefined;
  return { usd, atLimit: (m[2]?.toLowerCase() as AtLimit | undefined) ?? 'warn' };
}

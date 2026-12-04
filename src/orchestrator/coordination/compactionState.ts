/**
 * The agents whose compaction is running in this process. A ledger row
 * still "running" for an agent not in here was cut off by a restart. Its own
 * module so the health view (usage/tokenHealth.ts) can read it without
 * importing compaction.ts, which imports the health view; a shared primitive
 * (HB-1620: it was in the memory folder), so the usage folder reads it
 * without importing memory.
 */
export const compactingNow = new Set<string>();

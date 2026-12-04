/**
 * What writing an agent's context cap into its container's config came to
 * (memory/compaction.ts `syncContextCap`). In src/domain/ so the usage pass,
 * which is handed that function and backs off on 'failed' and
 * 'changed-by-hand', checks its words against the same list (HB-1620).
 */
export type CapOutcome = 'applied' | 'removed' | 'unchanged' | 'skipped' | 'changed-by-hand' | 'failed';

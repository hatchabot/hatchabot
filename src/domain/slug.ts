/**
 * An agent's slug: its name as its folders and runtime are named after it
 * (HB-1620: it was in lifecycle/provision.ts, which a feature imported only
 * for this).
 */

export function slugify(name: string): string {
  // Runs are already one '-', so one at each end is all a trim can find; `-+$` there was
  // quadratic on a long run of dashes (CodeQL js/polynomial-redos, HB-0617).
  const base = name.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return base || 'agent';
}

/**
 * An agent's slug: its name as its folders and runtime are named after it
 * (HB-1620: it was in lifecycle/provision.ts, which a feature imported only
 * for this).
 */

/** The longest a slug may be: what reads one checks it. */
const MAX_SLUG = 64;

export function slugify(name: string): string {
  // Runs are already one '-', so one at each end is all a trim can find; `-+$` there was
  // quadratic on a long run of dashes (CodeQL js/polynomial-redos, HB-0617).
  const base = name.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return base || 'agent';
}

/**
 * Is part of the name lost in its slug: a letter or digit it cannot hold
 * ("Кухня" is `agent`, "班级 1" is `1`), or all of it ("🍳")? Two such names
 * can have one slug and nothing in common (HB-2185).
 */
export function slugLosesPart(name: string): boolean {
  const letters = name.toLowerCase().match(/[\p{L}\p{N}]/gu) ?? [];
  return !letters.length || letters.some((c) => !/[a-z0-9]/.test(c));
}

/** The first slug for a name that is not taken: `agent`, else `agent-2`, `agent-3`, … */
export function freeSlug(name: string, taken: (slug: string) => boolean): string {
  const base = slugify(name);
  for (let n = 1; ; n++) {
    const end = n === 1 ? '' : `-${n}`;
    const slug = base.slice(0, MAX_SLUG - end.length).replace(/-$/, '') + end;
    if (!taken(slug)) return slug;
  }
}

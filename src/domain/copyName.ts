/** The longest name an agent may have: creating, renaming and every copy hold to it. */
const MAX_NAME = 64;
const COPY = ' (copy)';

/** What a copy is called when nobody names it: "Kitchen (copy)", a long name cut so that the two fit. web/app/templates.js offers the same. */
export function copyName(name: string): string {
  // Not in the middle of an emoji: half of one at the cut goes too.
  return name.slice(0, MAX_NAME - COPY.length).replace(/[\uD800-\uDBFF]$/, '').trimEnd() + COPY;
}

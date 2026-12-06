/**
 * `s` without the slashes at its end. A loop, not `replace(/\/+$/, '')`: that pattern starts
 * again at every slash of a run that does not end the string, so a long run costs the square
 * of its length (CodeQL js/polynomial-redos, HB-1691).
 */
export function withoutTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47) end--;
  return end === s.length ? s : s.slice(0, end);
}

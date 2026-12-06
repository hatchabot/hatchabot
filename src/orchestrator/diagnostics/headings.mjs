// The headings of the playbook and the architecture map (HB-1632): one
// splitter for every reader (playbook.ts, problemReport.ts and its search's
// worker, which runs headingLevels' own source) and for
// scripts/docs-archive.mjs, so all of them cut a text at the same lines.
// Plain JavaScript with no imports, as the worker and the script need.

/**
 * Each line's heading level: 2 for a `## ` line, 3 for a `### ` line, 0 for
 * any other line, and for one in a code fence (``` or ~~~, indented or not,
 * as in a list item): a heading quoted in a fence is part of the entry that
 * quotes it, never the start of another.
 */
export function headingLevels(lines) {
  const out = new Array(lines.length).fill(0);
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const marker = /^[ \t]*(```|~~~)/.exec(line);
    if (marker) fence = fence === null ? marker[1] : fence === marker[1] ? null : fence;
    else if (fence === null) out[i] = line.startsWith('### ') ? 3 : line.startsWith('## ') ? 2 : 0;
  }
  return out;
}

/** Where each heading line of these levels starts in a text, outside code fences. */
export function headingStarts(text, levels = [2, 3]) {
  const lines = text.split('\n');
  const level = headingLevels(lines);
  const at = [];
  for (let i = 0, offset = 0; i < lines.length; offset += lines[i].length + 1, i++) if (levels.includes(level[i])) at.push(offset);
  return at;
}

/**
 * A text cut at its heading lines of these levels, outside code fences:
 * [what is before the first, then each part from its heading to the next].
 * Joined, they are the text.
 */
export function cutAtHeadings(text, levels = [2, 3]) {
  const starts = headingStarts(text, levels);
  if (!starts.length) return [text];
  return [text.slice(0, starts[0]), ...starts.map((s, k) => text.slice(s, starts[k + 1] ?? text.length))];
}

/** The `### ` entries of a text, each from its heading to the next `## ` or `### ` heading (exact slices). */
export function entryChunks(text) {
  return cutAtHeadings(text).slice(1).filter((c) => c.startsWith('### '));
}

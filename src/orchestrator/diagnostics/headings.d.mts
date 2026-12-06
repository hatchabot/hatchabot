/** Each line's heading level (2 for `## `, 3 for `### `, else 0), outside code fences. */
export function headingLevels(lines: readonly string[]): number[];
/** Where each heading line of these levels starts in a text, outside code fences. */
export function headingStarts(text: string, levels?: readonly number[]): number[];
/** A text cut at its heading lines of these levels: [before the first, then each part]; joined, the text. */
export function cutAtHeadings(text: string, levels?: readonly number[]): string[];
/** The `### ` entries of a text, each from its heading to the next `## ` or `### ` heading. */
export function entryChunks(text: string): string[];

import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * A question whose yes takes something away says what on its button (HB-1637).
 * The page asks in its own dialog (askConfirm, web/app/core.js), whose buttons
 * said OK and Cancel for every question: a press of OK by habit deleted as
 * readily as it saved. This reads every question the page asks, as written,
 * and holds each one that opens with a verb of taking away to a button that
 * names that verb, in the danger style. How the dialog shows it is a UI
 * scenario (scripts/ui/runners-and-browsers.js, destructiveQuestionNamesItsAction).
 */
const APP = resolve(import.meta.dirname, '../web/app');
const TAKES_AWAY = ['Delete', 'Remove', 'Revoke', 'Drain', 'Forget', 'Detach', 'Discard', 'Unlink', 'Disconnect'];

/** The index of the `)` that closes the `(` at `open`: strings and template literals, with their `${…}`, skipped. */
function closeOf(t: string, open: number): number {
  const stack: Array<'`' | number> = [];
  let depth = 0;
  for (let i = open; i < t.length; i += 1) {
    const c = t[i]!;
    if (stack.at(-1) === '`') {
      if (c === '\\') i += 1;
      else if (c === '`') stack.pop();
      else if (c === '$' && t[i + 1] === '{') { stack.push(depth); depth += 1; i += 1; }
      continue;
    }
    if (c === "'" || c === '"') { for (i += 1; t[i] !== c; i += 1) if (t[i] === '\\') i += 1; continue; }
    if (c === '`') { stack.push('`'); continue; }
    if ('({['.includes(c)) depth += 1;
    else if (')}]'.includes(c)) {
      depth -= 1;
      if (c === '}' && stack.at(-1) === depth) stack.pop();
      if (depth === 0 && c === ')') return i;
    }
  }
  throw new Error('a call that never closes');
}

/** Every askConfirm( call of the page: where, its arguments as written, and the words its question opens with. */
function questions(): Array<{ at: string; args: string; opens: string }> {
  const found: Array<{ at: string; args: string; opens: string }> = [];
  for (const file of readdirSync(APP).filter((f) => f.endsWith('.js')).sort()) {
    const text = readFileSync(resolve(APP, file), 'utf8');
    for (const m of text.matchAll(/(?<![\w.])askConfirm\(/g)) {
      const open = m.index + 'askConfirm'.length;
      if (/function\s+$/.test(text.slice(0, m.index))) continue; // its own definition
      const args = text.slice(open + 1, closeOf(text, open));
      const opens = /^\s*(?:\w+\s*\?\s*)?[`'"]([^`'"]*)/.exec(args)?.[1] ?? '';
      found.push({ at: `${file}:${text.slice(0, m.index).split('\n').length}`, args, opens });
    }
  }
  return found;
}

describe('the questions the page asks (HB-1637)', () => {
  const all = questions();

  it('reads them all: about a hundred, in the page\'s scripts', () => {
    expect(all.length).toBeGreaterThan(90);
    expect(all.filter((q) => q.opens).length).toBeGreaterThan(80); // most are written where they are asked
  });

  it('one that opens with a verb of taking away names that verb on its button, in the danger style', () => {
    const unnamed = all
      .filter((q) => TAKES_AWAY.some((v) => q.opens.startsWith(`${v} `)))
      .filter((q) => {
        const verb = TAKES_AWAY.find((v) => q.opens.startsWith(`${v} `))!;
        return !new RegExp(`\\{ yes: '${verb}[^']*', danger: true \\}\\s*$`).test(q.args);
      })
      .map((q) => `${q.at}  ${q.opens.slice(0, 60)}`);
    expect(unnamed, 'give each its word: askConfirm(text, { yes: \'Delete\', danger: true })').toEqual([]);
    expect(all.filter((q) => TAKES_AWAY.some((v) => q.opens.startsWith(`${v} `))).length).toBeGreaterThan(30);
  });

  it('a button in the danger style says what it does, never OK; and no question tells the reader to press a word its buttons do not have', () => {
    const danger = all.filter((q) => /danger: true/.test(q.args));
    expect(danger.length).toBeGreaterThan(45);
    for (const q of danger) {
      const yes = /\{ yes: '([^']+)', danger: true \}\s*$/.exec(q.args)?.[1];
      expect(yes, q.at).toBeTruthy();
      expect(yes, q.at).not.toBe('OK');
      expect(yes!.length, `${q.at}: a word or three, not a sentence`).toBeLessThan(24);
    }
    // "OK — save it anyway" is true only of a question that keeps OK.
    for (const q of all.filter((x) => /\byes: '/.test(x.args))) {
      expect(/\bOK\b|\bCancel\b/.test(q.args.replace(/,\s*\{ yes: '[^']+'(, danger: true)? \}\s*$/, '')), `${q.at} speaks of OK or Cancel`).toBe(false);
    }
  });
});

import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseAst } from 'vite';
import type { Node } from '@oxc-project/types';
import { walkRuntime } from './helpers/routeBuilders.js';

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

type Question = { at: string; text: string; opens: string; yes?: string; danger: boolean };

function option(options: Node | undefined, key: string) {
  if (options?.type !== 'ObjectExpression') return;
  const last = options.properties.findLast(p => p.type === 'SpreadElement' || p.computed ||
    (p.key.type === 'Identifier' ? p.key.name === key : p.key.type === 'Literal' && p.key.value === key));
  if (last?.type === 'Property' && !last.computed) return last.value;
}

/** Inspect the call that supplies the words, including a Schedule question's positional options. */
function questions(file: string, code: string): Question[] {
  const found: Question[] = [];
  walkRuntime(parseAst(code), node => {
    if (node.type !== 'CallExpression') return;
    const callee = node.callee;
    const name = callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier'
      ? callee.property.name : callee.type === 'Identifier' ? callee.name : '';
    if (!['askConfirm', 'confirm', 'askTask'].includes(name)) return;
    const task = name === 'askTask';
    const [message, options] = node.arguments.slice(task ? 1 : 0);
    if (!message || (message.type === 'Identifier' && message.name === 'text' && file === 'sheetstate.js')) return;
    const yes = task ? node.arguments[2] : option(options, 'yes');
    const danger = task ? node.arguments[3] : option(options, 'danger');
    const text = code.slice(message.start, message.end);
    found.push({
      at: `${file}:${code.slice(0, node.start).split('\n').length}`, text,
      opens: /^\s*(?:\w+\s*\?\s*)?[`'"]([^`'"]*)/.exec(text)?.[1] ?? '',
      yes: yes?.type === 'Literal' && typeof yes.value === 'string' ? yes.value : undefined,
      danger: danger?.type === 'Literal' && danger.value === true,
    });
  });
  return found;
}

describe('the questions the page asks (HB-1637)', () => {
  const all = readdirSync(APP).filter(f => f.endsWith('.js')).sort()
    .flatMap(file => questions(file, readFileSync(resolve(APP, file), 'utf8')));

  it('reads each pane call’s question, button and danger style independently of its cancellation signal', () => {
    const code = [
      "save.confirm('Remove this link?', { yes: 'Remove', danger: true });",
      "session.confirm('Discard changes?', { signal, danger: true, yes: 'Discard' });",
      "schedule.askTask(signal, 'Delete the task?', 'Delete', true);",
    ].join('\n');
    expect(questions('pane.js', code).map(q => [q.opens, q.yes, q.danger])).toEqual([
      ['Remove this link?', 'Remove', true], ['Discard changes?', 'Discard', true], ['Delete the task?', 'Delete', true],
    ]);
  });

  it('reads them all: about a hundred, in the page\'s scripts', () => {
    expect(all.length).toBeGreaterThan(90);
    expect(all.filter((q) => q.opens).length).toBeGreaterThan(80); // most are written where they are asked
  });

  it('one that opens with a verb of taking away names that verb on its button, in the danger style', () => {
    const unnamed = all
      .filter((q) => TAKES_AWAY.some((v) => q.opens.startsWith(`${v} `)))
      .filter((q) => {
        const verb = TAKES_AWAY.find((v) => q.opens.startsWith(`${v} `))!;
        return !q.danger || !(q.yes === verb || q.yes?.startsWith(verb + ' '));
      })
      .map((q) => `${q.at}  ${q.opens.slice(0, 60)}`);
    expect(unnamed, 'give each its word: askConfirm(text, { yes: \'Delete\', danger: true })').toEqual([]);
    expect(all.filter((q) => TAKES_AWAY.some((v) => q.opens.startsWith(`${v} `))).length).toBeGreaterThan(30);
  });

  it('a button in the danger style says what it does, never OK; and no question tells the reader to press a word its buttons do not have', () => {
    const danger = all.filter((q) => q.danger);
    expect(danger.length).toBeGreaterThan(45);
    for (const q of danger) {
      const { yes } = q;
      expect(yes, q.at).toBeTruthy();
      expect(yes, q.at).not.toBe('OK');
      expect(yes!.length, `${q.at}: a word or three, not a sentence`).toBeLessThan(24);
    }
    // "OK — save it anyway" is true only of a question that keeps OK.
    for (const q of all.filter(x => x.yes !== undefined)) {
      expect(/\bOK\b|\bCancel\b/.test(q.text), `${q.at} speaks of OK or Cancel`).toBe(false);
    }
  });
});

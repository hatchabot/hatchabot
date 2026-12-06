import { readFileSync } from 'node:fs';
import vm from 'node:vm';

/**
 * The page's own markup helpers (web/app/core.js: html`…`, raw, untrustedTexts and their Html, HB-1623), in a
 * context of their own, for tests that run the page's functions. With `esc` given (a sandbox's
 * stub, as the tests of web/app/ give one), html`…` escapes with it; without, with the page's.
 */
export function pageMarkup(esc?: (v: unknown) => string): {
  Html: new (s: string) => string;
  esc: (v: unknown) => string;
  raw: (s: unknown) => string;
  html: (strings: TemplateStringsArray, ...values: unknown[]) => string;
  untrustedTexts: (name: string) => { slot: (text: unknown) => string; fill: (root: unknown) => void };
  setTextAsParsed: (el: { localName?: string; textContent: string }, text: unknown) => void;
} {
  const core = readFileSync(new URL('../../web/app/core.js', import.meta.url), 'utf8');
  const piece = (re: RegExp, what: string): string => {
    const m = re.exec(core);
    if (!m) throw new Error(`no ${what} in web/app/core.js`);
    return m[0];
  };
  const fn = (name: string) => piece(new RegExp(`^function ${name}\\([^\\n]*\\) \\{\\n[\\s\\S]*?^\\}`, 'm'), `function ${name}`);
  const src = [piece(/^class Html extends String \{\}$/m, 'class Html'), esc ? '' : fn('esc'), fn('raw'), fn('htmlPart'), fn('html'), fn('untrustedTexts'), fn('setTextAsParsed')].join('\n');
  return vm.runInNewContext(`${src}\n({ Html, esc, raw, html, untrustedTexts, setTextAsParsed })`, esc ? { esc } : {});
}
/** A turn of latest(key) (web/app/core.js, HB-1624). */
export type PageTurn = { ok: () => boolean; draw: <T>(fn: () => T) => T | undefined; answered: () => boolean };
/** latest(key, owner?), with latest.now(key, owner?): the turn under way. */
export type PageLatest = ((key: string, owner?: object) => PageTurn) & { now: (key: string, owner?: object) => PageTurn };
/**
 * The page's latest(key) (web/app/core.js, HB-1624): the newest turn of a key is the one whose answer
 * draws. Each call gives one with turns of its own, for a sandbox of its own.
 */
export function pageLatest(): PageLatest {
  const core = readFileSync(new URL('../../web/app/core.js', import.meta.url), 'utf8');
  const turns = /^const latestTurns = new Map\(\), latestOwned = new WeakMap\(\);$/m.exec(core)?.[0];
  const fn = /^function latest\([^\n]*\) \{\n[\s\S]*?^\}/m.exec(core)?.[0];
  const now = /^latest\.now = [^\n]*$/m.exec(core)?.[0];
  if (!turns || !fn || !now) throw new Error('no latestTurns, function latest or latest.now in web/app/core.js');
  return vm.runInNewContext(`${turns}\n${fn}\n${now}\nlatest`, { Map });
}

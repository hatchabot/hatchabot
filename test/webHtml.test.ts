/**
 * The page's escaping template (web/app/core.js, HB-1623): html`…` escapes every value put in
 * as esc() does, between tags and in a quoted attribute, unless the value is html`…` itself or
 * raw(…); arrays are taken item by item and joined; null, undefined and false draw nothing. What
 * it returns goes wherever a string of markup did. The page's own functions, run as they ship.
 */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { pageMarkup } from './helpers/pageMarkup.js';

const { html, raw, esc, Html, untrustedTexts, setTextAsParsed } = pageMarkup();
const HOSTILE = `<img src=x onerror="alert('hi')">&`;
const ESCAPED = '&lt;img src=x onerror=&quot;alert(&#39;hi&#39;)&quot;&gt;&amp;';

describe('html`…`', () => {
  it('escapes a value as esc() does, the five characters that matter, between tags and in an attribute', () => {
    expect(esc(HOSTILE)).toBe(ESCAPED);
    expect(String(html`<b title="${HOSTILE}">${HOSTILE}</b>`)).toBe(`<b title="${ESCAPED}">${ESCAPED}</b>`);
    // A quote cannot end the attribute it is put into, in either kind of quotes.
    expect(String(html`<i data-a="${'" data-on-click="x'}" data-b='${"' data-on-click='x"}'>`))
      .toBe(`<i data-a="&quot; data-on-click=&quot;x" data-b='&#39; data-on-click=&#39;x'>`);
  });

  it('puts in html`…` and raw(…) as they are: no value is escaped twice', () => {
    const inner = html`<b>${HOSTILE}</b>`;
    expect(String(html`<p>${inner}</p>`)).toBe(`<p><b>${ESCAPED}</b></p>`);
    expect(String(html`<p>${raw('<hr>')}</p>`)).toBe('<p><hr></p>');
    expect(String(html`<p>${html`${html`<i>${'<'}</i>`}`}</p>`)).toBe('<p><i>&lt;</i></p>');
    expect(raw(inner)).toBe(inner);
  });

  it('takes an array item by item, nested ones too, joined with nothing', () => {
    expect(String(html`<ul>${['<a>', html`<li>${'b'}</li>`, ['c', raw('<br>')]]}</ul>`)).toBe('<ul>&lt;a&gt;<li>b</li>c<br></ul>');
    expect(String(html`<ul>${[]}</ul>`)).toBe('<ul></ul>');
  });

  it('draws null, undefined and false as nothing, and other values as their text', () => {
    expect(String(html`[${null}|${undefined}|${false}]`)).toBe('[||]');
    expect(String(html`[${0}|${true}|${12.5}|${''}]`)).toBe('[0|true|12.5|]');
    expect(String(raw(null))).toBe('');
    expect(String(raw(undefined))).toBe('');
    expect(String(raw(7))).toBe('7');
  });

  it('goes wherever a string of markup did: innerHTML, + and `${}`, join, string methods, JSON', () => {
    const h = html`<b>${'x'}</b>`;
    expect(h).toBeInstanceOf(Html);
    expect('<p>' + h + '</p>').toBe('<p><b>x</b></p>');
    expect(`<p>${h}</p>`).toBe('<p><b>x</b></p>');
    expect([h, h].join('')).toBe('<b>x</b><b>x</b>');
    expect(h.includes('<b>')).toBe(true);
    expect(h.replace('x', 'y')).toBe('<b>y</b>');
    expect(h.length).toBe(8);
    expect(JSON.stringify({ h })).toBe('{"h":"<b>x</b>"}');
    // What a browser's innerHTML setter does with it: takes its text.
    const el = { inner: '', set innerHTML(v: unknown) { this.inner = String(v); } };
    el.innerHTML = h;
    expect(el.inner).toBe('<b>x</b>');
  });

  it('is text again once esc() is given it: an html`…` put through esc is escaped', () => {
    expect(esc(html`<b>x</b>`)).toBe('&lt;b&gt;x&lt;/b&gt;');
  });

  it('is truthy even when empty, and not === another with the same markup: compare String(x)', () => {
    expect(Boolean(html``)).toBe(true);
    expect(html`<b></b>` === html`<b></b>`).toBe(false);
    expect(String(html`<b></b>`) === String(html`<b></b>`)).toBe(true);
  });
});

describe('untrustedTexts: what others wrote, as a marked element\'s whole content (HB-1623)', () => {
  /** A root holding elements with these slot attributes, as querySelectorAll finds them by prefix. */
  const rootWith = (...slots: string[]) => {
    const els = slots.map((slot) => ({ dataset: { textSlot: slot }, textContent: '', set: 0 }));
    for (const el of els) {
      let text = '';
      Object.defineProperty(el, 'textContent', { get: () => text, set: (v: string) => { text = v; el.set++; } });
    }
    return { els, querySelectorAll: (sel: string) => els.filter((el) => el.dataset.textSlot.startsWith(/\^="([^"]*)"/.exec(sel)![1]!)) };
  };
  it('draws an empty, marked slot: the text is not in the markup, so nothing in it can close the element', () => {
    const texts = untrustedTexts('t');
    const markup = String(html`<pre ${texts.slot(HOSTILE)}></pre><b ${texts.slot(null)}></b>`);
    expect(markup).toBe('<pre data-untrusted data-text-slot="t:0"></pre><b data-untrusted data-text-slot="t:1"></b>');
    expect(markup).not.toContain('img');
  });
  it('fills each slot of its name with its text, as text, and only those; the same texts drawn again make the same markup', () => {
    const texts = untrustedTexts('t');
    const first = String(html`${texts.slot(HOSTILE)} ${texts.slot('two')}`);
    const root = rootWith('t:0', 't:1', 'other:0', 'tx:0');
    texts.fill(root);
    expect(root.els.map((el) => el.textContent)).toEqual([HOSTILE, 'two', '', '']);
    // Filled again with the same: nothing is set twice (a scroll or a selection in it stays).
    texts.fill(root);
    expect(root.els.map((el) => el.set)).toEqual([1, 1, 0, 0]);
    const again = untrustedTexts('t');
    expect(String(html`${again.slot('changed')} ${again.slot('two')}`)).toBe(first);
  });
  it('sets a text as the parser left it in markup: line ends as \\n, and in a <pre> one newline at the start dropped', () => {
    const el = (localName: string) => ({ localName, textContent: '' });
    const pre = el('pre'), div = el('div');
    setTextAsParsed(pre, '\nfirst\r\nsecond\rthird');
    expect(pre.textContent).toBe('first\nsecond\nthird');
    setTextAsParsed(pre, '\r\n\nafter a blank line');
    expect(pre.textContent).toBe('\nafter a blank line');
    setTextAsParsed(div, '\nkept');
    expect(div.textContent).toBe('\nkept');
    // Through a fill too: a slot that is a <pre> loses its first newline; one that is not keeps it.
    const texts = untrustedTexts('p');
    String(html`<pre ${texts.slot('\nbody')}></pre><span ${texts.slot('\nline')}></span>`);
    const slots = [{ localName: 'pre', dataset: { textSlot: 'p:0' }, textContent: '' }, { localName: 'span', dataset: { textSlot: 'p:1' }, textContent: '' }];
    texts.fill({ querySelectorAll: () => slots });
    expect(slots.map((s) => s.textContent)).toEqual(['body', '\nline']);
  });
});

describe('the join page\'s copy of html`…` (web/app/join.js, HB-1623)', () => {
  // The join page loads theme.js and join.js alone: core.js starts the app's own page when it loads.
  const read = (name: string) => readFileSync(new URL(`../web/app/${name}`, import.meta.url), 'utf8');
  const core = read('core.js'), join = read('join.js');
  const piece = (src: string, re: RegExp) => re.exec(src)?.[0];
  const PIECES: [string, RegExp][] = [
    ['class Html', /^class Html extends String \{\}$/m],
    // Each function with the one-line comment over it, when it has one.
    ...['esc', 'htmlPart', 'html'].map((name): [string, RegExp] => [`function ${name}`, new RegExp(`^(?:/\\*\\*[^\\n]*\\*/\\n)?function ${name}\\([^\\n]*\\) \\{\\n[\\s\\S]*?^\\}`, 'm')]),
  ];
  it.each(PIECES)('%s is core.js\'s, word for word, with its comment', (_what, re) => {
    const theirs = piece(core, re);
    expect(theirs).toBeTruthy();
    expect(piece(join, re)).toBe(theirs);
  });
  it('escapes and nests as the app\'s does', () => {
    const src = PIECES.map(([, re]) => piece(join, re)).join('\n');
    const own = vm.runInNewContext(`${src}\n({ html })`, {}) as { html: typeof html };
    expect(String(own.html`<b title="${HOSTILE}">${HOSTILE}${own.html`<i>${['<', own.html`<br>`]}</i>`}</b>`))
      .toBe(`<b title="${ESCAPED}">${ESCAPED}<i>&lt;<br></i></b>`);
  });
});

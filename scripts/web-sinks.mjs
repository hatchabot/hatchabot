// What the page's scripts write as markup and fetch by hand, counted for check-web.mjs (HB-1623).
//
// 1. A write of markup (`.innerHTML =` or `+=`, `.outerHTML =`, `.srcdoc =`, `.insertAdjacentHTML(where, …)`,
//    `Object.assign(el, { innerHTML: … })`, `.setHTMLUnsafe(…)`, `Document.parseHTMLUnsafe(…)`,
//    `.createContextualFragment(…)`, a DOMParser's `.parseFromString(…)`, `document.write(…)`,
//    `.setAttribute('srcdoc', …)`) is escaped by construction only when its value is an html`…` template (web/app/core.js:
//    every value put in is escaped unless it is html`…` itself or raw(…)), an empty string, or
//    a string with nothing put in. Anything else is escaped, if at all, by hand: htmlWrites
//    lists those writes, and check-web holds each file to a ceiling that only goes down.
//    A conditional whose every branch is one of those counts as one of those.
// 2. A request is made through api() (web/app/core.js) or sfFetch (web/app/signin.js), which
//    ask the second factor when the server wants it; rawFetches lists the fetch( calls made
//    anywhere else, window.fetch(, self.fetch( and globalThis.fetch( too. Only those two
//    functions, each the top-level one of its own file, are passed by: not another of the name.
// 3. raw(…) puts its markup in unescaped (web/app/core.js): rawMarkup lists each one, so a new
//    one is seen and its reason read.
//
// And the names the page's scripts share (HB-1625). Every element's id is also a property of
// window, so `loginDlg.showModal()` reaches #loginDlg with nothing declared, until a script
// declares a name `loginDlg`, or the id changes, and then it reaches something else or throws:
// 4. bareIds lists each name a script reads or writes that no scope round it and no page script
//    declares, when it is an element's id in the page (elementIds): reach it with $('id') (web/app/core.js).
// 5. idNames lists each name declared at the top of a script that is an element's id: two things of
//    one name, the element's window property hidden by the script's.
//
// 6. An answer that comes after a later one of the same thing draws nothing: latest(key) in
//    web/app/core.js (HB-1624). staleCounters lists the counters written by hand for it instead: each
//    `++` of a name ending in Gen, Seq or Epoch (`++chanOpenGen`, `bp.gen++`), and each `++` whose number
//    is kept to compare after an await (`const mine = ++n`, `gen = ++n`), whatever n is called.
import { parseAst } from 'vite';

const MARKUP_PROPS = new Set(['innerHTML', 'outerHTML', 'srcdoc']);
/** A call whose first argument is markup the browser parses. */
const MARKUP_CALLS = new Set(['setHTMLUnsafe', 'parseHTMLUnsafe', 'createContextualFragment', 'parseFromString']);
/** The functions whose fetch( is the request made properly, by file of web/app/. */
const FETCHERS = { 'core.js': 'api', 'signin.js': 'sfFetch' };

/** Is `node` an html`…` template, an empty string, a string with nothing put in, or a choice of only those? */
export function safeMarkup(node) {
  if (!node) return false;
  switch (node.type) {
    case 'TaggedTemplateExpression': return node.tag.type === 'Identifier' && node.tag.name === 'html';
    case 'Literal': return typeof node.value === 'string';
    case 'TemplateLiteral': return node.expressions.length === 0;
    case 'ConditionalExpression': return safeMarkup(node.consequent) && safeMarkup(node.alternate);
    default: return false;
  }
}

function propName(member) {
  if (member?.type !== 'MemberExpression') return '';
  if (!member.computed && member.property.type === 'Identifier') return member.property.name;
  if (member.computed && member.property.type === 'Literal' && typeof member.property.value === 'string') return member.property.value;
  return '';
}

function walk(node, visit, fns = []) {
  if (!node || typeof node.type !== 'string') return;
  let inner = fns;
  if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') inner = [...fns, node.__name ?? node.id?.name ?? ''];
  if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init && /Function/.test(node.init.type)) node.init.__name = node.id.name;
  visit(node, inner);
  for (const k of Object.keys(node)) {
    if (k === 'type' || k === 'start' || k === 'end' || k === '__name') continue;
    const v = node[k];
    if (Array.isArray(v)) v.forEach((c) => walk(c, visit, inner));
    else if (v && typeof v.type === 'string') walk(v, visit, inner);
  }
}

function lineOf(code, offset) {
  return code.slice(0, offset).split('\n').length;
}

/** lineOf for many offsets of one script: the line an offset is on, found among the script's line starts. */
function linesOf(code) {
  const starts = [0];
  for (let i = code.indexOf('\n'); i >= 0; i = code.indexOf('\n', i + 1)) starts.push(i + 1);
  return (offset) => {
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= offset) lo = mid; else hi = mid - 1; }
    return lo + 1;
  };
}

/**
 * @param {string} code one of the page's scripts
 * @returns {{ line: number, sink: string }[]} its writes of markup whose value is not escaped by construction
 */
export function htmlWrites(code) {
  const out = [];
  const count = (n, sink, value) => { if (!safeMarkup(value)) out.push({ line: lineOf(code, n.start), sink }); };
  walk(parseAst(code), (n) => {
    if (n.type === 'AssignmentExpression' && MARKUP_PROPS.has(propName(n.left))) count(n, propName(n.left), n.right);
    if (n.type !== 'CallExpression') return;
    const name = propName(n.callee);
    if (name === 'insertAdjacentHTML') count(n, name, n.arguments[1]);
    else if (MARKUP_CALLS.has(name)) count(n, name, n.arguments[0]);
    else if ((name === 'write' || name === 'writeln') && n.callee.object.type === 'Identifier' && n.callee.object.name === 'document') count(n, `document.${name}`, n.arguments[0]);
    else if (name === 'setAttribute' && n.arguments[0]?.type === 'Literal' && String(n.arguments[0].value).toLowerCase() === 'srcdoc') count(n, 'srcdoc', n.arguments[1]);
    else if (name === 'assign' && n.callee.object.type === 'Identifier' && n.callee.object.name === 'Object') {
      for (const arg of n.arguments.slice(1)) {
        if (arg.type !== 'ObjectExpression') continue;
        for (const p of arg.properties) {
          const key = p.type === 'Property' ? (p.key.type === 'Identifier' && !p.computed ? p.key.name : p.key.type === 'Literal' ? String(p.key.value) : '') : '';
          if (MARKUP_PROPS.has(key)) count(p, key, p.value);
        }
      }
    }
  });
  return out;
}

/**
 * @param {string} code one of the page's scripts
 * @param {string} [file] its name in web/app/ (core.js's api and signin.js's sfFetch are passed by only there)
 * @returns {{ line: number, within: string }[]} its fetch( calls made outside api() and sfFetch
 */
export function rawFetches(code, file = '') {
  const out = [];
  const ast = parseAst(code);
  // The one function of this file whose fetch( is passed by: declared at the top of the script.
  const fetcher = ast.body.flatMap((s) => s.type === 'FunctionDeclaration' ? [[s.id?.name, s]]
    : s.type === 'VariableDeclaration' ? s.declarations.filter((d) => d.id.type === 'Identifier' && d.init && /Function/.test(d.init.type)).map((d) => [d.id.name, d.init]) : [])
    .find(([name]) => Object.hasOwn(FETCHERS, file) && name === FETCHERS[file])?.[1];
  walk(ast, (n, fns) => {
    if (n.type !== 'CallExpression') return;
    const c = n.callee;
    const isFetch = (c.type === 'Identifier' && c.name === 'fetch') || (propName(c) === 'fetch' && c.object.type === 'Identifier' && ['window', 'self', 'globalThis'].includes(c.object.name));
    const inFetcher = fetcher && n.start >= fetcher.start && n.end <= fetcher.end;
    if (isFetch && !inFetcher) out.push({ line: lineOf(code, n.start), within: fns.filter(Boolean).at(-1) ?? '(top level)' });
  });
  return out;
}

/**
 * @param {string} code one of the page's scripts
 * @returns {{ line: number, within: string }[]} its raw(…) calls: markup put in unescaped
 */
export function rawMarkup(code) {
  const out = [];
  walk(parseAst(code), (n, fns) => {
    if (n.type === 'CallExpression' && n.callee.type === 'Identifier' && n.callee.name === 'raw') out.push({ line: lineOf(code, n.start), within: fns.filter(Boolean).at(-1) ?? '(top level)' });
  });
  return out;
}

/**
 * @param {string} code one of the page's scripts
 * @returns {{ line: number, within: string, call: string }[]} its calls of the browser's own questions, confirm( and
 *   prompt( (bare, or window., self. or globalThis.'s): the page asks in its own dialog instead (askConfirm, HB-1626)
 */
export function nativeAsks(code) {
  const out = [];
  walk(parseAst(code), (n, fns) => {
    if (n.type !== 'CallExpression') return;
    const c = n.callee;
    const call = c.type === 'Identifier' ? c.name
      : c.type === 'MemberExpression' && c.object.type === 'Identifier' && ['window', 'self', 'globalThis'].includes(c.object.name) ? propName(c) : '';
    if (call === 'confirm' || call === 'prompt') out.push({ line: lineOf(code, n.start), within: fns.filter(Boolean).at(-1) ?? '(top level)', call });
  });
  return out;
}

/**
 * The ids a page's elements may have that a script could name bare: each `id="…"` that is a name,
 * in the page's markup and in the markup its scripts write.
 * @param {...string} texts the page, and its scripts
 * @returns {Set<string>}
 */
export function elementIds(...texts) {
  return new Set(texts.flatMap((t) => [...t.matchAll(/\sid="([A-Za-z_$][\w$]*)"/g)].map((m) => m[1])));
}

function bindingNames(p) {
  if (!p) return [];
  if (p.type === 'Identifier') return [p.name];
  if (p.type === 'ObjectPattern') return p.properties.flatMap((q) => bindingNames(q.type === 'RestElement' ? q.argument : q.value));
  if (p.type === 'ArrayPattern') return p.elements.flatMap(bindingNames);
  if (p.type === 'AssignmentPattern') return bindingNames(p.left);
  if (p.type === 'RestElement') return bindingNames(p.argument);
  return [];
}

/**
 * The names declared at the top of a script, each with where: what every page script can reach.
 * @param {string} code
 * @returns {{ name: string, line: number }[]}
 */
export function topNames(code) {
  const out = [], lineAt = linesOf(code);
  for (const st of parseAst(code).body) {
    if ((st.type === 'FunctionDeclaration' || st.type === 'ClassDeclaration') && st.id) out.push({ name: st.id.name, line: lineAt(st.start) });
    else if (st.type === 'VariableDeclaration') for (const d of st.declarations) for (const name of bindingNames(d.id)) out.push({ name, line: lineAt(d.start) });
  }
  return out;
}

const FUNCTION = /^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/;
/** The var and function names a function's body (or a script) declares for the whole of it: not its inner functions'. */
function hoisted(node, into) {
  if (!node || typeof node.type !== 'string') return;
  if (node.type === 'VariableDeclaration' && node.kind === 'var') for (const d of node.declarations) for (const n of bindingNames(d.id)) into.add(n);
  if (node.type === 'FunctionDeclaration') { if (node.id) into.add(node.id.name); return; }
  if (FUNCTION.test(node.type) || node.type === 'ClassDeclaration' || node.type === 'ClassExpression') return;
  for (const k of Object.keys(node)) {
    if (k === 'type' || k === 'start' || k === 'end') continue;
    const v = node[k];
    if (Array.isArray(v)) v.forEach((c) => hoisted(c, into));
    else if (v && typeof v.type === 'string') hoisted(v, into);
  }
}
/** The names a block's own statements declare in it: let, const, class and function. */
function lexical(statements) {
  const s = new Set();
  for (const st of statements) {
    if (st.type === 'VariableDeclaration' && st.kind !== 'var') for (const d of st.declarations) for (const n of bindingNames(d.id)) s.add(n);
    else if ((st.type === 'FunctionDeclaration' || st.type === 'ClassDeclaration') && st.id) s.add(st.id.name);
  }
  return s;
}

/**
 * Each name a script reads or writes that no scope round it declares (a function's parameters
 * and its own names, a block's, a loop's, a catch's, a class's), its own top level included:
 * what it takes from the page's other scripts, or from window.
 * @param {string} code
 * @returns {{ name: string, line: number }[]}
 */
export function freeNames(code) {
  const out = [], lineAt = linesOf(code);
  const bound = (chain, n) => chain.some((s) => s.has(n));
  // A pattern that declares: only its defaults and computed keys are read.
  function declares(p, chain) {
    if (!p) return;
    if (p.type === 'AssignmentPattern') { declares(p.left, chain); visit(p.right, chain); }
    else if (p.type === 'ObjectPattern') for (const q of p.properties) { if (q.type === 'RestElement') declares(q.argument, chain); else { if (q.computed) visit(q.key, chain); declares(q.value, chain); } }
    else if (p.type === 'ArrayPattern') p.elements.forEach((e) => declares(e, chain));
    else if (p.type === 'RestElement') declares(p.argument, chain);
  }
  // What an assignment writes: the names of a pattern, or any expression.
  function writes(p, chain) {
    if (!p) return;
    if (p.type === 'ObjectPattern') for (const q of p.properties) { if (q.type === 'RestElement') writes(q.argument, chain); else { if (q.computed) visit(q.key, chain); writes(q.value, chain); } }
    else if (p.type === 'ArrayPattern') p.elements.forEach((e) => writes(e, chain));
    else if (p.type === 'AssignmentPattern') { writes(p.left, chain); visit(p.right, chain); }
    else if (p.type === 'RestElement') writes(p.argument, chain);
    else visit(p, chain);
  }
  function block(statements, chain) {
    const inner = [...chain, lexical(statements)];
    for (const st of statements) visit(st, inner);
  }
  function visit(node, chain) {
    if (!node || typeof node.type !== 'string') return;
    switch (node.type) {
      case 'Program': {
        const s = lexical(node.body);
        hoisted(node, s);
        for (const st of node.body) visit(st, [s]);
        return;
      }
      case 'FunctionDeclaration': case 'FunctionExpression': case 'ArrowFunctionExpression': {
        const s = new Set();
        if (node.type === 'FunctionExpression' && node.id) s.add(node.id.name);
        if (node.type !== 'ArrowFunctionExpression') s.add('arguments');
        for (const p of node.params) for (const n of bindingNames(p)) s.add(n);
        const inner = [...chain, s];
        for (const p of node.params) declares(p, inner);
        if (node.body.type !== 'BlockStatement') { visit(node.body, inner); return; }
        hoisted(node.body, s);
        block(node.body.body, inner);
        return;
      }
      case 'ClassDeclaration': case 'ClassExpression': {
        visit(node.superClass, chain);
        const inner = node.id ? [...chain, new Set([node.id.name])] : chain;
        for (const m of node.body.body) {
          if (m.computed) visit(m.key, inner);
          if (m.type === 'StaticBlock') block(m.body, inner);
          else visit(m.value, inner);
        }
        return;
      }
      case 'BlockStatement': block(node.body, chain); return;
      case 'SwitchStatement': {
        visit(node.discriminant, chain);
        const inner = [...chain, lexical(node.cases.flatMap((c) => c.consequent))];
        for (const c of node.cases) { visit(c.test, inner); for (const st of c.consequent) visit(st, inner); }
        return;
      }
      case 'ForStatement': case 'ForInStatement': case 'ForOfStatement': {
        const d = node.init ?? node.left;
        const inner = d?.type === 'VariableDeclaration' && d.kind !== 'var' ? [...chain, lexical([d])] : chain;
        for (const k of ['init', 'left', 'test', 'update', 'right', 'body']) visit(node[k], inner);
        return;
      }
      case 'CatchClause': visit(node.body, [...chain, new Set(bindingNames(node.param))]); return;
      case 'VariableDeclaration': for (const d of node.declarations) { declares(d.id, chain); visit(d.init, chain); } return;
      case 'LabeledStatement': visit(node.body, chain); return;
      case 'BreakStatement': case 'ContinueStatement': case 'MetaProperty': return;
      case 'MemberExpression': visit(node.object, chain); if (node.computed) visit(node.property, chain); return;
      case 'Property': case 'MethodDefinition': case 'PropertyDefinition': if (node.computed) visit(node.key, chain); visit(node.value, chain); return;
      case 'AssignmentExpression': writes(node.left, chain); visit(node.right, chain); return;
      case 'Identifier': if (!bound(chain, node.name)) out.push({ name: node.name, line: lineAt(node.start) }); return;
    }
    for (const k of Object.keys(node)) {
      if (k === 'type' || k === 'start' || k === 'end') continue;
      const v = node[k];
      if (Array.isArray(v)) v.forEach((c) => visit(c, chain));
      else if (v && typeof v.type === 'string') visit(v, chain);
    }
  }
  visit(parseAst(code), []);
  return out;
}

/**
 * @param {string} code one of the page's scripts
 * @param {{ ids: Set<string>, declared: Set<string> }} page the ids of its page's elements (elementIds),
 *   and the names its page's scripts declare at their top (topNames)
 * @returns {{ line: number, name: string }[]} each element it reaches by its id as a bare name
 */
export function bareIds(code, { ids, declared }) {
  return freeNames(code).filter((r) => ids.has(r.name) && !declared.has(r.name) && !WINDOW_OWN.has(r.name)).map(({ line, name }) => ({ line, name }));
}

/**
 * Names the window (or the language) defines itself. Its own properties win over
 * a named element, so a bare `location` or `confirm` is never the element with that
 * id, and `$('location')` would be the wrong fix: such a name is not counted.
 */
const WINDOW_OWN = new Set([
  ...Object.getOwnPropertyNames(globalThis),
  'window', 'self', 'top', 'parent', 'opener', 'frames', 'length', 'closed', 'name', 'status', 'origin', 'event', 'external',
  'document', 'location', 'history', 'navigator', 'screen', 'visualViewport', 'customElements', 'performance', 'crypto', 'caches',
  'indexedDB', 'localStorage', 'sessionStorage', 'isSecureContext', 'crossOriginIsolated', 'devicePixelRatio',
  'innerWidth', 'innerHeight', 'outerWidth', 'outerHeight', 'scrollX', 'scrollY', 'pageXOffset', 'pageYOffset',
  'screenX', 'screenY', 'screenLeft', 'screenTop', 'toolbar', 'menubar', 'statusbar', 'scrollbars', 'personalbar', 'locationbar',
  'alert', 'confirm', 'prompt', 'print', 'open', 'close', 'stop', 'focus', 'blur', 'find', 'scroll', 'scrollTo', 'scrollBy',
  'postMessage', 'getSelection', 'getComputedStyle', 'matchMedia', 'requestAnimationFrame', 'cancelAnimationFrame',
  'requestIdleCallback', 'cancelIdleCallback', 'fetch', 'atob', 'btoa', 'console',
]);

/**
 * @param {string} code one of the page's scripts
 * @param {Set<string>} ids the ids of its page's elements (elementIds)
 * @returns {{ line: number, name: string }[]} the names it declares at its top that are an element's id
 */
export function idNames(code, ids) {
  return topNames(code).filter((t) => ids.has(t.name));
}

/** A name for a generation, a sequence or an epoch: what a counter of turns is called. */
const COUNTER = /(Gen|Seq|Epoch)$|^(gen|seq|epoch)$/;
/**
 * @param {string} code one of the page's scripts
 * @returns {{ line: number, counter: string }[]} its stale-answer counters written by hand: a `++` of a
 *   …Gen, …Seq or …Epoch, or a `++` whose number is kept (`const mine = ++n`, `gen = ++n`)
 */
export function staleCounters(code) {
  const out = [], lineAt = linesOf(code);
  const visit = (node, parent) => {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'UpdateExpression' && node.operator === '++') {
      const counter = node.argument.type === 'Identifier' ? node.argument.name : propName(node.argument);
      const kept = (parent?.type === 'VariableDeclarator' && parent.init === node) || (parent?.type === 'AssignmentExpression' && parent.right === node);
      if (COUNTER.test(counter) || kept) out.push({ line: lineAt(node.start), counter: counter || '(computed)' });
    }
    for (const k of Object.keys(node)) {
      if (k === 'type' || k === 'start' || k === 'end') continue;
      const v = node[k];
      if (Array.isArray(v)) v.forEach((c) => visit(c, node));
      else if (v && typeof v.type === 'string') visit(v, node);
    }
  };
  visit(parseAst(code), null);
  return out;
}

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
//    increment (`++`, `+= 1`, `n = n + 1`) of a name ending in Gen, Seq, Epoch or Turn (`++chanOpenGen`,
//    `bp.gen++`), and each one whose number is kept, or copied, to compare after an await (`const mine = ++n`
//    and `mine === n`, `el.dataset.read = String(Number(el.dataset.read || 0) + 1)`, `const epoch = n` and
//    `epoch === n`), whatever n is called; not a plain id (`const id = ++nextId`), never compared with it.
//
// 7. A button kept busy while a request is out: withBusy(button, fn) in web/app/core.js (HB-1626). busyPairs lists
//    the pairs made by hand instead: in one function, `X.disabled = true` and, after an await, `X.disabled = false`
//    of the same X (as written), whether or not it is turned on again as withBusy would (its options turn it on again
//    only on a failure, only while the view is still theirs, with its words): a ceiling keeps the rest in sight.
//
// 8. What a file offers the page's other files (HB-1625). The page's scripts are classic, not modules: each top-level
//    name of one is every other's to use, with nothing to say which are meant to be. A file names those it offers in
//    a comment, `/* offers: a, b, c */` (offersOf; a file that offers nothing needs none), and crossFileUses lists each
//    name a file takes from another file of its page, once, at its first use. Each feature registers its own actions.
import { parseAst as parseScript } from 'vite';

/**
 * Each script parsed once for every count below: check-web asks them all of every file, and parsing the same
 * code again for each was half its time (HB-1640). The counts only read the tree; walk() marks a function with
 * the name it is assigned to (__name), the same name each time.
 */
const trees = new Map();
function parseAst(code) {
  let tree = trees.get(code);
  if (!tree) trees.set(code, tree = parseScript(code));
  return tree;
}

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
export function topNames(code, { mutableOnly = false } = {}) {
  const out = [], lineAt = linesOf(code);
  for (const st of parseAst(code).body) {
    if (mutableOnly && !(st.type === 'VariableDeclaration' && st.kind !== 'const')) continue;
    if ((st.type === 'FunctionDeclaration' || st.type === 'ClassDeclaration') && st.id) out.push({ name: st.id.name, line: lineAt(st.start) });
    else if (st.type === 'VariableDeclaration') for (const d of st.declarations) for (const name of bindingNames(d.id)) out.push({ name, line: lineAt(d.start) });
  }
  return out;
}

/** Each feature registers its own top-level functions in a literal at script load. */
export function registeredActions(code, fail, file) {
  const ast = parseAst(code), body = ast.body;
  const functions = new Map();
  const tableBinding = body.flatMap(st => st.declarations ?? []).find(d => d.id.name === 'pageActions')?.id;
  const declaration = name => body.find(st => st.type === 'FunctionDeclaration' && st.id.name === name);
  const lookup = declaration('actionFor');
  const result = lookup?.body.body.find(st => st.type === 'ReturnStatement')?.argument;
  const lookupTable = result?.type === 'MemberExpression' && result.computed && result.property.type === 'Identifier'
    && result.property.name === lookup.params[0]?.name ? result.object : null;
  for (const st of body) {
    if (st.type === 'FunctionDeclaration') functions.set(st.id.name, 0);
    if (st.type === 'VariableDeclaration') for (const d of st.declarations) {
      if (d.id.type === 'Identifier' && FUNCTION.test(d.init?.type)) functions.set(d.id.name, d.end);
    }
  }
  const calls = new Set(body.filter(st => st.type === 'ExpressionStatement').map(st => st.expression));
  const directRegistrations = new Set([...calls].filter(call => call.type === 'CallExpression' && call.callee.name === 'registerActions').map(call => call.callee));
  if (file === 'core.js') directRegistrations.add(declaration('registerActions')?.id);
  const names = [];
  walk(ast, (node, within) => {
    // Core owns the table, but only the markup dispatcher may call a registered action by name.
    const name = node.type === 'Identifier' ? node.name : node.type === 'MemberExpression' ? globalKey(node) : null;
    const inRegistry = file === 'core.js' && (within[0] === 'registerActions' || node === lookupTable);
    if (file && ((name === 'actionFor' && node !== lookup?.id && !(file === 'actions.js' && within[0] === 'runActions')) ||
        (name === 'pageActions' && node !== tableBinding && !inRegistry))) {
      fail('only the markup dispatcher may look up a page action');
    }
    if (name === 'registerActions' && !directRegistrations.has(node)) {
      fail('call registerActions directly so the feature registration can be checked');
    }
    if (node.type !== 'CallExpression' || node.callee.name !== 'registerActions') return;
    const [table] = node.arguments;
    if (!calls.has(node) || node.arguments.length !== 1 || table?.type !== 'ObjectExpression') {
      fail('registerActions needs a top-level call with an object of local functions');
      return;
    }
    for (const prop of table.properties) {
      if (!prop.shorthand || prop.value.type !== 'Identifier') {
        fail('registerActions entries must be shorthand names of local functions');
        continue;
      }
      const name = prop.value.name;
      if (!functions.has(name)) fail(`the action table names "${name}", which is not defined as a top-level function in this script`);
      else if (functions.get(name) > node.start) fail(`the action "${name}" is registered before its function is initialized`);
      names.push(name);
    }
  });
  return names;
}

const GLOBAL_ALIASES = new Set(['window', 'self', 'globalThis']);
function globalKey(member) {
  const key = member.property;
  return key.type === 'TemplateLiteral' && !key.expressions.length ? key.quasis[0].value.cooked : propName(member);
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
 * @returns {{ name: string, line: number, write: boolean }[]}
 */
export function freeNames(code, onFree = undefined, { globalNames, file, onProblem } = {}) {
  const ast = parseAst(code);
  const out = [], lineAt = linesOf(code);
  const bound = (chain, n) => chain.some((s) => s.has(n));
  function reference(node, chain, write = false) {
    if (!bound(chain, node.name)) {
      out.push({ name: node.name, line: lineAt(node.start), write });
      onFree?.(node);
    }
  }
  // Keep possible aliases with their lexical bindings. Resolve after visiting all declarations:
  // a callback may be declared before the alias it will use when called.
  const aliases = new WeakMap();
  function recordAlias(id, value, chain) {
    if (!globalNames || id?.type !== 'Identifier' || !value) return;
    if (!['Identifier', 'MemberExpression', 'ChainExpression'].includes(value.type)) return;
    const scope = chain.findLast(s => s.has(id.name));
    if (!scope) return;
    if (!aliases.has(scope)) aliases.set(scope, new Map());
    const names = aliases.get(scope);
    if (!names.has(id.name)) names.set(id.name, []);
    names.get(id.name).push({ value, chain });
  }
  function globalReceiver(node, chain, seen = new Set()) {
    if (node.type === 'ChainExpression') return globalReceiver(node.expression, chain, seen);
    if (node.type === 'MemberExpression') return GLOBAL_ALIASES.has(globalKey(node)) && globalReceiver(node.object, chain, seen);
    if (node.type !== 'Identifier') return false;
    const scope = chain.findLast(s => s.has(node.name));
    if (!scope) return GLOBAL_ALIASES.has(node.name);
    const sources = aliases.get(scope)?.get(node.name);
    if (!sources || seen.has(sources)) return false;
    seen.add(sources);
    return sources.some(source => globalReceiver(source.value, source.chain, seen));
  }
  function member(node, chain, write = false) {
    const key = node.property, name = globalKey(node);
    if (globalNames && (globalNames.has(name) || (!name && node.computed && key.type !== 'Literal'))) {
      out.push({ name, line: lineAt(key.start), write, receiver: node.object, chain });
    }
    visit(node.object, chain);
    if (node.computed) visit(key, chain);
  }
  // A pattern that declares: only its defaults and computed keys are read.
  function declares(p, chain) {
    if (!p) return;
    if (p.type === 'AssignmentPattern') { recordAlias(p.left, p.right, chain); declares(p.left, chain); visit(p.right, chain); }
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
    else if (p.type === 'Identifier') reference(p, chain, true);
    else if (p.type === 'MemberExpression') member(p, chain, true);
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
        if (node.left && node.left.type !== 'VariableDeclaration') writes(node.left, inner);
        else visit(node.left, inner);
        for (const k of ['init', 'test', 'update', 'right', 'body']) visit(node[k], inner);
        return;
      }
      case 'CatchClause': visit(node.body, [...chain, new Set(bindingNames(node.param))]); return;
      case 'VariableDeclaration':
        for (const d of node.declarations) { recordAlias(d.id, d.init, chain); declares(d.id, chain); visit(d.init, chain); }
        return;
      case 'LabeledStatement': visit(node.body, chain); return;
      case 'BreakStatement': case 'ContinueStatement': case 'MetaProperty': return;
      case 'MemberExpression': member(node, chain); return;
      case 'Property': case 'MethodDefinition': case 'PropertyDefinition': if (node.computed) visit(node.key, chain); visit(node.value, chain); return;
      case 'AssignmentExpression':
        if (node.operator === '=') recordAlias(node.left, node.right, chain);
        writes(node.left, chain);
        visit(node.right, chain);
        return;
      case 'UpdateExpression': writes(node.argument, chain); return;
      case 'Identifier': reference(node, chain); return;
    }
    for (const k of Object.keys(node)) {
      if (k === 'type' || k === 'start' || k === 'end') continue;
      const v = node[k];
      if (Array.isArray(v)) v.forEach((c) => visit(c, chain));
      else if (v && typeof v.type === 'string') visit(v, chain);
    }
  }
  visit(ast, []);
  if (!globalNames) return out;
  return out.flatMap(ref => {
    if (!ref.receiver) return [ref];
    if (!globalReceiver(ref.receiver, ref.chain)) return [];
    if (ref.name) return [{ name: ref.name, line: ref.line, write: ref.write }];
    const message = file + ': line ' + ref.line + ': computed global property cannot be resolved to its declaring script';
    if (!onProblem) throw new Error(message);
    onProblem(message);
    return [];
  });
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

/** A name for a generation, a sequence, an epoch or a turn: what a counter of turns is called. */
const COUNTER = /(Gen|Seq|Epoch|Turn)$|^(gen|seq|epoch|turn)$/;
const COMPARE = new Set(['===', '!==', '==', '!=', '<', '<=', '>', '>=']);
/** The name a counter goes by: an identifier's, or a property's (`bp.gen`, `el.dataset.read`). */
const counterName = (n) => (n?.type === 'Identifier' ? n.name : propName(n));
/** `x` itself, out of `Number(x)`, `x || 0` and `x ?? 0`: what a `+ 1` adds one to. */
function unwrapNumber(n) {
  if (n?.type === 'CallExpression' && n.callee.type === 'Identifier' && n.callee.name === 'Number' && n.arguments.length === 1) return unwrapNumber(n.arguments[0]);
  if (n?.type === 'LogicalExpression' && (n.operator === '||' || n.operator === '??') && n.right.type === 'Literal' && n.right.value === 0) return unwrapNumber(n.left);
  return n;
}
const isOne = (n) => n?.type === 'Literal' && n.value === 1;
/**
 * @param {string} code one of the page's scripts
 * @param {string} [file] its name in web/app/: latest itself, in core.js, is the one meant
 * @returns {{ line: number, counter: string }[]} its stale-answer counters written by hand, each place one goes up:
 *   - an increment (`++`, `+= 1`, `n = n + 1`) of a name ending in Gen, Seq, Epoch or Turn;
 *   - an increment whose new number is kept (`const mine = ++n`, `gen = n += 1`, `const read = String(Number(el.dataset.read || 0) + 1)`)
 *     and compared after with the counter (`mine === n`, `el.dataset.read === read`), or with what it is written to (a mark of
 *     the newest answered: `answered = turn` and `turn < answered`), whatever the counter is called;
 *   - an increment of a name whose number is copied (`const epoch = n`, `{ epoch: n }`) and compared after with it.
 *   A plain id (`const id = ++nextId`), never compared with its counter, is not one.
 */
export function staleCounters(code, file = '') {
  const out = [], lineAt = linesOf(code), ast = parseAst(code);
  const own = file === 'core.js' ? ast.body.find((s) => s.type === 'FunctionDeclaration' && s.id?.name === 'latest') : null;
  const each = (node, visit, parent = null) => {
    if (!node || typeof node.type !== 'string' || node === own) return;
    visit(node, parent);
    for (const k of Object.keys(node)) {
      if (k === 'type' || k === 'start' || k === 'end') continue;
      const v = node[k];
      if (Array.isArray(v)) v.forEach((c) => each(c, visit, node));
      else if (v && typeof v.type === 'string') each(v, visit, node);
    }
  };
  // What is compared with what, and what each name is written from, by name.
  const compared = new Set(), writtenFrom = new Map(), parents = new Map();
  const names = (n) => { const found = []; each(n, (m) => { if (m.type === 'Identifier') found.push(m.name); }); return found; };
  each(ast, (n, parent) => {
    parents.set(n, parent);
    if (n.type === 'BinaryExpression' && COMPARE.has(n.operator)) {
      const a = counterName(n.left), b = counterName(n.right);
      if (a && b) { compared.add(`${a} ${b}`); compared.add(`${b} ${a}`); }
    }
    const to = n.type === 'AssignmentExpression' && n.operator === '=' ? counterName(n.left) : n.type === 'VariableDeclarator' && n.id.type === 'Identifier' ? n.id.name : '';
    const from = n.type === 'AssignmentExpression' ? n.right : n.type === 'VariableDeclarator' ? n.init : null;
    if (to && from) for (const v of names(from)) writtenFrom.set(v, new Set([...(writtenFrom.get(v) ?? []), to]));
  });
  // Where its new number goes: past String(…) and Number(…), the name it is kept in.
  const keptIn = (n) => {
    let at = n, up = parents.get(at);
    while (up?.type === 'CallExpression' && up.callee.type === 'Identifier' && (up.callee.name === 'String' || up.callee.name === 'Number') && up.arguments[0] === at) { at = up; up = parents.get(at); }
    if (up?.type === 'VariableDeclarator' && up.init === at && up.id.type === 'Identifier') return up.id.name;
    if (up?.type === 'AssignmentExpression' && up.operator === '=' && up.right === at) return counterName(up.left);
    return '';
  };
  // Each increment: the node, the counter's name, and whether it is a `+ 1` that writes nothing back.
  const ups = [], written = new Set();
  const text = (n) => code.slice(n.start, n.end);
  each(ast, (n) => {
    if (n.type === 'UpdateExpression' && n.operator === '++') ups.push({ n, counter: counterName(n.argument) || '(computed)', sum: false });
    else if (n.type === 'AssignmentExpression' && n.operator === '+=' && isOne(n.right)) ups.push({ n, counter: counterName(n.left) || '(computed)', sum: false });
    else if (n.type === 'AssignmentExpression' && n.operator === '=' && n.right.type === 'BinaryExpression' && n.right.operator === '+'
      && ((isOne(n.right.right) && text(n.right.left) === text(n.left)) || (isOne(n.right.left) && text(n.right.right) === text(n.left)))) {
      written.add(n.right); // its `n + 1` is this increment, not another
      ups.push({ n, counter: counterName(n.left) || '(computed)', sum: false });
    } else if (n.type === 'BinaryExpression' && n.operator === '+' && (isOne(n.right) || isOne(n.left)) && !written.has(n)) {
      const counter = counterName(unwrapNumber(isOne(n.right) ? n.left : n.right));
      if (counter) ups.push({ n, counter, sum: true });
    }
  });
  // Names whose number is copied as it is: `const epoch = n`, `epoch = n`, `{ epoch: n }`.
  const copies = new Map();
  const copy = (to, from) => { const c = counterName(from); if (to && c && (from.type === 'Identifier' || from.type === 'MemberExpression')) copies.set(c, new Set([...(copies.get(c) ?? []), to])); };
  each(ast, (n) => {
    if (n.type === 'VariableDeclarator' && n.id.type === 'Identifier' && n.init) copy(n.id.name, n.init);
    if (n.type === 'AssignmentExpression' && n.operator === '=') copy(counterName(n.left), n.right);
    if (n.type === 'Property' && !n.computed && n.key.type === 'Identifier') copy(n.key.name, n.value);
  });
  const inc = new Set(ups.filter((u) => !u.sum).map((u) => u.counter));
  for (const { n, counter, sum } of ups) {
    const kept = keptIn(n);
    const comparedKept = kept && (compared.has(`${kept} ${counter}`) || [...(writtenFrom.get(kept) ?? [])].some((to) => to !== kept && compared.has(`${kept} ${to}`)));
    const copied = !sum && inc.has(counter) && [...(copies.get(counter) ?? [])].some((v) => compared.has(`${v} ${counter}`));
    if ((!sum && COUNTER.test(counter)) || comparedKept || copied) out.push({ line: lineAt(n.start), counter });
  }
  return out.sort((a, b) => a.line - b.line);
}

const FUNCTION_NODE = /^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/;
/**
 * @param {string} code one of the page's scripts
 * @param {string} [file] its name in web/app/: withBusy's own pair, in core.js, is the one meant
 * @returns {{ line: number, button: string, within: string }[]} its buttons kept busy by hand: in one function (not one
 *   inside it), `X.disabled = true`, and later `X.disabled = false` of the same X with an await between them
 */
export function busyPairs(code, file = '') {
  const out = [], lineAt = linesOf(code);
  const own = (fn, name) => {
    const offs = [], ons = [], awaits = [];
    const visit = (n) => {
      if (!n || typeof n.type !== 'string' || (n !== fn.body && FUNCTION_NODE.test(n.type))) return;
      if (n.type === 'AwaitExpression') awaits.push(n.start);
      if (n.type === 'AssignmentExpression' && n.operator === '=' && propName(n.left) === 'disabled' && n.right.type === 'Literal' && typeof n.right.value === 'boolean') {
        (n.right.value ? offs : ons).push({ button: code.slice(n.left.object.start, n.left.object.end).replace(/\s+/g, ''), at: n.start });
      }
      for (const k of Object.keys(n)) {
        if (k === 'type' || k === 'start' || k === 'end') continue;
        const v = n[k];
        if (Array.isArray(v)) v.forEach(visit);
        else if (v && typeof v.type === 'string') visit(v);
      }
    };
    visit(fn.body);
    for (const off of offs) {
      if (ons.some((on) => on.button === off.button && on.at > off.at && awaits.some((w) => w > off.at && w < on.at))) out.push({ line: lineAt(off.at), button: off.button, within: name });
    }
  };
  walk(parseAst(code), (n, fns) => {
    if (FUNCTION_NODE.test(n.type) && !(file === 'core.js' && n.id?.name === 'withBusy')) own(n, fns.filter(Boolean).at(-1) ?? '(anonymous)');
  });
  return out;
}

/**
 * The names a script offers the page's other scripts: those its `/* offers: a, b, c *\/` comment lists (HB-1625).
 * @param {string} code
 * @returns {{ names: string[], line: number } | null} the names and the comment's line, or null with no such comment
 */
export function offersOf(code) {
  const m = /\/\*\s*offers:([^*]*)\*\//.exec(code);
  return m ? { names: m[1].split(/[\s,]+/).filter(Boolean), line: lineOf(code, m.index) } : null;
}

/**
 * Each top-level name of another script of its page that a script uses (HB-1625): once, at its first use.
 * @param {string} code
 * @param {string} file its name in web/app/
 * @param {Map<string, string>} owner each top-level name of the page's scripts, and the file that declares it
 * @returns {{ line: number, name: string, from: string }[]}
 */
export function crossFileUses(code, file, owner, { writesOnly = false, onProblem } = {}) {
  const seen = new Set(), out = [];
  for (const { name, line, write } of freeNames(code, undefined, { globalNames: owner, file, onProblem })) {
    if (writesOnly && !write) continue;
    const from = owner.get(name);
    if (!from || from === file || seen.has(name)) continue;
    seen.add(name);
    out.push({ line, name, from });
  }
  return out;
}

import { transformSync } from 'esbuild';
import {
  isCallExpression, isElementAccessExpression, isNoSubstitutionTemplateLiteral, isPropertyAccessExpression, isStringLiteral, type Node,
} from 'typescript/unstable/ast';
import { API } from 'typescript/unstable/sync';

/**
 * How a file of src/api/ reaches past the services to the raw store and deps
 * (HB-1621), counted for test/sizeRatchets.test.ts: storeWritesInApi
 * (countStoreWrites) and rawContextInRoutes (countRawContext).
 *
 * Both read esbuild's printing of the file, as tokens: a type, a comment, a
 * string, a template's text or a regex is never a name, and parentheses
 * esbuild does not need are gone. Names are followed through the file, not by
 * scope: a name that ever holds the store holds it everywhere. What they
 * follow: destructuring at any depth (`const { settings: { models }, store }
 * = ctx`, the rest of it, a quoted or computed key, a parameter's pattern), a
 * name given the context or the store (`const c = ctx`, `{ ...ctx }`, `s =
 * store`, `const s = ok ? store : other`), and a name typed RouteContext or
 * Store. What they do not: a value built around one (`const box = [store]`,
 * `() => store`), handed to a function in another file, or reached by Reflect.
 */

/** A token of esbuild's printing: a name, a punctuator, or a literal (a string, a template's text, a regex, a number) read as one, so a word in it is never a name. */
type Tok = { k: 'name' | 'punct' | 'lit'; v: string };
const PUNCT = ['...', '===', '!==', '**=', '<<=', '>>=', '>>>', '&&=', '||=', '??=', '=>', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '++', '--', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '**', '<<', '>>'];
const REGEX_AFTER = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^', '=>', '==', '===', '!=', '!==', '&&', '||', '??', '+=', '-=', '<=', '>=']);
const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'instanceof', 'yield', 'await']);

export function tokensOf(code: string): Tok[] {
  const out: Tok[] = [];
  const braces: Array<'block' | 'template'> = [];
  let i = 0;
  const template = (): void => {
    // From just inside a template (after ` or a `}` closing ${…}): its text to the end, or to the next ${.
    while (i < code.length) {
      if (code[i] === '\\') { i += 2; continue; }
      if (code[i] === '`') { i++; out.push({ k: 'lit', v: '`' }); return; }
      if (code[i] === '$' && code[i + 1] === '{') { i += 2; braces.push('template'); out.push({ k: 'lit', v: '`' }); return; }
      i++;
    }
  };
  while (i < code.length) {
    const c = code[i]!;
    if (/\s/.test(c)) { i++; continue; }
    if (c === '/' && code[i + 1] === '/') { while (i < code.length && code[i] !== '\n') i++; continue; }
    if (c === '/' && code[i + 1] === '*') { i = code.indexOf('*/', i + 2); i = i < 0 ? code.length : i + 2; continue; }
    if (/[A-Za-z_$#]/.test(c)) { const m = /^#?[\w$]+/.exec(code.slice(i))!; out.push({ k: 'name', v: m[0] }); i += m[0].length; continue; }
    if (/\d/.test(c) || (c === '.' && /\d/.test(code[i + 1] ?? ''))) { const m = /^[\w.]+/.exec(code.slice(i))!; out.push({ k: 'lit', v: m[0] }); i += m[0].length; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < code.length && code[j] !== c) j += code[j] === '\\' ? 2 : 1;
      out.push({ k: 'lit', v: code.slice(i, j + 1) }); i = j + 1; continue;
    }
    if (c === '`') { i++; template(); continue; }
    if (c === '/') {
      const prev = out.at(-1);
      if (!prev || (prev.k === 'punct' && REGEX_AFTER.has(prev.v)) || (prev.k === 'name' && REGEX_AFTER_WORD.has(prev.v))) {
        let j = i + 1; let inClass = false;
        while (j < code.length && (inClass || code[j] !== '/')) { if (code[j] === '\\') j++; else if (code[j] === '[') inClass = true; else if (code[j] === ']') inClass = false; j++; }
        j++; while (/[a-z]/.test(code[j] ?? '')) j++;
        out.push({ k: 'lit', v: code.slice(i, j) }); i = j; continue;
      }
    }
    if (c === '{') { braces.push('block'); out.push({ k: 'punct', v: '{' }); i++; continue; }
    if (c === '}') { if (braces.pop() === 'template') { i++; template(); continue; } out.push({ k: 'punct', v: '}' }); i++; continue; }
    const p = PUNCT.find((q) => code.startsWith(q, i) && !(q === '?.' && /\d/.test(code[i + 2] ?? '')));
    out.push({ k: 'punct', v: p ?? c }); i += p?.length ?? 1;
  }
  return out;
}

const OPEN: Record<string, string> = { '{': '}', '[': ']', '(': ')' };
/** The index of the bracket that closes the one at `at`. */
function closing(toks: Tok[], at: number): number {
  let depth = 0;
  for (let i = at; i < toks.length; i++) {
    const t = toks[i]!;
    if (t.k !== 'punct') continue;
    if (OPEN[t.v]) depth++;
    else if (t.v === '}' || t.v === ']' || t.v === ')') { depth--; if (depth === 0) return i; }
  }
  return toks.length - 1;
}

/** A pattern's entries ({…} or […], from `at` to its closing bracket): each one's tokens, split at the commas between them. */
function entries(toks: Tok[], at: number, end: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let from = at + 1;
  for (let i = at + 1; i < end; i++) {
    const t = toks[i]!;
    if (t.k === 'punct' && OPEN[t.v]) { i = closing(toks, i); continue; }
    if (t.k === 'punct' && t.v === ',') { if (i > from) out.push([from, i]); from = i + 1; }
  }
  if (end > from) out.push([from, end]);
  return out;
}

/** The names a binding target (a name, or a pattern from `at`) binds, by their token index; defaults aside. */
function bound(toks: Tok[], at: number): number[] {
  const t = toks[at]!;
  if (t.k === 'name') return [at];
  if (t.k !== 'punct' || (t.v !== '{' && t.v !== '[')) return [];
  const out: number[] = [];
  for (const [a, b] of entries(toks, at, closing(toks, at))) {
    if (toks[a]!.v === '...') out.push(...bound(toks, a + 1));
    else if (t.v === '[') out.push(...bound(toks, a));
    else {
      const colon = toks.slice(a, b).findIndex((x, n) => x.v === ':' && (n === 1 || toks[a]!.v === '['));
      out.push(...bound(toks, colon < 0 ? a : a + colon + 1));
    }
  }
  return out;
}

/**
 * A pattern entry's key, from `at`: a name, a quoted name, or a computed one
 * (`['store']`; '' when it is not a plain string, so it may be any key); and
 * where the entry's value starts.
 */
function keyOf(toks: Tok[], at: number): { key: string; valueAt: number } {
  const t = toks[at]!;
  if (t.v === '[' && t.k === 'punct') {
    const end = closing(toks, at);
    const only = toks[at + 1]!;
    const key = end === at + 2 && only.k === 'lit' && /^["']/.test(only.v) ? only.v.slice(1, -1) : '';
    return { key, valueAt: toks[end + 1]?.v === ':' ? end + 2 : end + 1 };
  }
  return { key: t.k === 'lit' && /^["']/.test(t.v) ? t.v.slice(1, -1) : t.v, valueAt: toks[at + 1]?.v === ':' ? at + 2 : at };
}

interface Decl { target: number; init: [number, number] }
/** Where an initializer that starts at `from` ends: at its `,` or `;`, or the bracket that closes around it. */
function initEnd(toks: Tok[], from: number): number {
  let depth = 0;
  for (let k = from; k < toks.length; k++) {
    const x = toks[k]!;
    if (x.k !== 'punct') continue;
    if (OPEN[x.v]) depth++;
    else if (x.v === '}' || x.v === ']' || x.v === ')') { if (depth === 0) return k; depth--; }
    else if (depth === 0 && (x.v === ',' || x.v === ';')) return k;
  }
  return toks.length;
}
/**
 * Every `const`/`let`/`var` declarator with an initializer, and every plain
 * assignment to a name (`s = store`, a default's `{ s = store }`): where its
 * target starts, and its initializer's tokens.
 */
function declarations(toks: Tok[]): Decl[] {
  const out: Decl[] = [];
  const seen = new Set<number>();
  for (let i = 0; i < toks.length; i++) {
    if (toks[i]!.k !== 'name' || !['const', 'let', 'var'].includes(toks[i]!.v)) continue;
    for (let j = i + 1; toks[j];) {
      const t = toks[j]!;
      const afterTarget = t.k === 'punct' && (t.v === '{' || t.v === '[') ? closing(toks, j) + 1 : j + 1;
      seen.add(j);
      if (toks[afterTarget]?.v !== '=') {
        // `let s;` or `let s, t = …`: a binding with no value yet.
        out.push({ target: j, init: [afterTarget, afterTarget] });
        if (toks[afterTarget]?.v !== ',') break;
        j = afterTarget + 1; continue;
      }
      const k = initEnd(toks, afterTarget + 1);
      out.push({ target: j, init: [afterTarget + 1, k] });
      if (toks[k]?.v !== ',') break;
      j = k + 1;
    }
  }
  for (let i = 1; i < toks.length; i++) {
    if (toks[i]!.v !== '=' || toks[i]!.k !== 'punct' || toks[i - 1]!.k !== 'name' || seen.has(i - 1)) continue;
    if (toks[i - 2]?.v === '.' || toks[i - 2]?.v === '?.') continue;
    out.push({ target: i - 1, init: [i + 1, initEnd(toks, i + 1)] });
  }
  return out;
}

/** Where each function's parameters start (`function f(a, { b })`, `(a) =>`, `a =>`, a method's `m(a) {`): a name, or a pattern. */
function parameterTargets(toks: Tok[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < toks.length; i++) {
    if (toks[i]!.v === '=>' && toks[i - 1]?.k === 'name') out.push(i - 1);
    if (toks[i]!.v !== '(' || toks[i]!.k !== 'punct') continue;
    const j = closing(toks, i);
    const before = toks[i - 1];
    const isParams = toks[j + 1]?.v === '=>' || before?.v === 'function' || (before?.k === 'name' && toks[i - 2]?.v === 'function')
      || (toks[j + 1]?.v === '{' && before?.k === 'name' && !['if', 'for', 'while', 'switch', 'catch', 'with', 'return', 'typeof', 'await', 'in', 'of'].includes(before.v));
    if (isParams) for (const [x] of entries(toks, i, j)) out.push(toks[x]!.v === '...' ? x + 1 : x);
  }
  return out;
}

/**
 * The values an initializer (tokens a..b) may be, parentheses aside: itself,
 * or each branch of a `?:` and each operand of `??`, `||` and `&&`.
 */
function valuesOf(toks: Tok[], a: number, b: number): Array<[number, number]> {
  const cuts: number[] = []; let depth = 0; let ternary = false;
  for (let i = a; i < b; i++) {
    const v = toks[i]!.k === 'punct' ? toks[i]!.v : '';
    if (OPEN[v]) depth++; else if (v === '}' || v === ']' || v === ')') depth--;
    else if (depth === 0 && ['?', ':', '??', '||', '&&'].includes(v)) { cuts.push(i); if (v === '?') ternary = true; }
  }
  const bounds = [a - 1, ...cuts, b];
  const parts = bounds.slice(0, -1).map((c, n) => [c + 1, bounds[n + 1]!] as [number, number]);
  return (ternary ? parts.slice(1) : parts).flatMap(([x, y]) => {
    let inner = false;
    while (y - x >= 2 && toks[x]!.v === '(' && closing(toks, x) === y - 1) { x++; y--; inner = true; }
    return inner ? valuesOf(toks, x, y) : [[x, y] as [number, number]];
  });
}

const RAW_KEYS = new Set(['store', 'deps']);
const isMember = (toks: Tok[], i: number) => toks[i - 1]?.k === 'punct' && (toks[i - 1]!.v === '.' || toks[i - 1]!.v === '?.');
/** An object's key (`store: x`), not a use of the name. */
const isKey = (toks: Tok[], i: number) => toks[i + 1]?.v === ':' && (toks[i - 1]?.v === '{' || toks[i - 1]?.v === ',');

/**
 * Each reach past the services through the RouteContext in a file of src/api/
 * (HB-1621): a read of its `store` or `deps` (`ctx.store`, `ctx?.deps`, and
 * any `ctx[…]`), and each use of a name that holds one: taken from the
 * context by a pattern, at any depth (`const { settings: { models }, store }
 * = ctx`, `{ store: s }`), or given one (`const s = store`, `t = ctx.store`,
 * `const s = ok ? store : other`). A part taken out of one counts once, where
 * it is taken (`const { publicUrl } = deps`, `{ store: { getAgent } }`). The
 * context is `ctx`, a name typed RouteContext, a name it is given to (`const
 * c = ctx`) and the rest of it (`const { trace, ...rest } = ctx`). The names
 * a pattern or a declaration binds are not uses, nor an object's key (`store:
 * x`) or a member (`x.store`).
 */
export function countRawContext(text: string): number {
  const ctxNames = new Set(['ctx']);
  const rawNames = new Set<string>();
  // Parameters typed RouteContext (esbuild drops the type): by name, or destructured.
  for (const m of text.matchAll(/([A-Za-z_$][\w$]*)\s*\??\s*:\s*(?:(?:Readonly|Pick|Omit|Partial|Required)<\s*)?RouteContext\b/g)) ctxNames.add(m[1]!);
  for (const m of text.matchAll(/\{([^{}]*)\}\s*:\s*(?:(?:Readonly|Pick|Omit|Partial|Required)<\s*)?RouteContext\b/g)) {
    for (const e of m[1]!.split(',')) {
      const [key, local] = e.split(/[:=]/).map((x) => x.trim());
      if (RAW_KEYS.has(key!)) rawNames.add(local && /^[A-Za-z_$][\w$]*$/.test(local) ? local : key!);
    }
  }
  const toks = tokensOf(transformSync(text, { loader: 'ts', legalComments: 'none' }).code);
  const decls = declarations(toks);
  const bindings = new Set([...decls, ...parameterTargets(toks).map((target) => ({ target }))].flatMap((d) => bound(toks, d.target)));
  const ctxRead = (i: number) => toks[i]!.k === 'name' && ctxNames.has(toks[i]!.v) && !isMember(toks, i)
    && ((['.', '?.'].includes(toks[i + 1]?.v ?? '') && RAW_KEYS.has(toks[i + 2]?.v ?? '')) || toks[i + 1]?.v === '[' || (toks[i + 1]?.v === '?.' && toks[i + 2]?.v === '['));
  const rawUse = (i: number) => toks[i]!.k === 'name' && rawNames.has(toks[i]!.v) && !bindings.has(i) && !isMember(toks, i) && !isKey(toks, i);
  /** Tokens a..b are the context itself, or its store or deps itself (`ctx.store`, `ctx[k]`, a name that holds one): not a value read from one. */
  const exactly = ([a, b]: [number, number], what: 'ctx' | 'raw'): boolean => {
    const t = toks[a];
    // `{ ...ctx }`: a copy of the context is the context.
    if (what === 'ctx' && t?.v === '{' && closing(toks, a) === b - 1) {
      return entries(toks, a, b - 1).some(([x, y]) => toks[x]!.v === '...' && y === x + 2 && ctxNames.has(toks[x + 1]!.v));
    }
    if (!t || t.k !== 'name' || b <= a) return false;
    if (b - a === 1) return (what === 'ctx' ? ctxNames : rawNames).has(t.v);
    if (what === 'ctx' || !ctxNames.has(t.v)) return false;
    const next = toks[a + 1]!.v;
    if (b - a === 3 && (next === '.' || next === '?.') && RAW_KEYS.has(toks[a + 2]!.v)) return true;
    const bracket = next === '[' ? a + 1 : next === '?.' && toks[a + 2]?.v === '[' ? a + 2 : -1;
    return bracket > 0 && closing(toks, bracket) === b - 1;
  };
  const holds = (a: number, b: number, what: 'ctx' | 'raw') => valuesOf(toks, a, b).some((v) => exactly(v, what));
  const taken = new Set<number>();
  // Who holds the context, or its store or deps, or a part taken from them: until nothing more is learned.
  for (let changed = true; changed;) {
    changed = false;
    const add = (set: Set<string>, name: string) => { if (!set.has(name)) { set.add(name); changed = true; } };
    for (const { target, init: [a, b] } of decls) {
      const t = toks[target]!;
      const isCtx = holds(a, b, 'ctx');
      const holdsRaw = holds(a, b, 'raw');
      if (t.k === 'name') { if (isCtx) add(ctxNames, t.v); else if (holdsRaw) add(rawNames, t.v); continue; }
      if (!isCtx || t.v !== '{') continue;
      for (const [ea, eb] of entries(toks, target, closing(toks, target))) {
        if (toks[ea]!.v === '...') { for (const n of bound(toks, ea + 1)) add(ctxNames, toks[n]!.v); continue; }
        const { key, valueAt } = keyOf(toks, ea);
        if (key !== '' && !RAW_KEYS.has(key)) continue;
        if (toks[valueAt]?.k === 'name') add(rawNames, toks[valueAt]!.v);
        else if (valueAt < eb) taken.add(ea); // `{ store: { getAgent } }`: a part taken out, once
      }
    }
  }
  let n = taken.size;
  for (let i = 0; i < toks.length; i++) if (ctxRead(i) || rawUse(i)) n++;
  return n;
}

const featureStores = new Set(['usage', 'connections', 'accounts', 'budgets', 'members', 'aiSources', 'inbox', 'modelLedger', 'memoryProposals', 'agentCalls', 'appPending', 'problemReports', 'cronMarks', 'plannedAgents', 'agentEnv', 'contextResets', 'mgmtCards']);

/**
 * Recognize Store and its feature stores as write receivers, including local
 * names bound by a type annotation, assignment or destructuring pattern.
 */
function storeReceivers(text: string, toks: Tok[]): (i: number) => boolean {
  const names = new Set([...text.matchAll(/([A-Za-z_$][\w$]*)\s*\??\s*:\s*(?:(?:Readonly|Pick|Omit|Partial|Required)<\s*)?(?:Store|BudgetStorage|MemberData|LedgerStorage|ProposalsStore|PeersStore|ConsultsStore|AgentAppsStore|PendingDropStore|OldPendingStore|ReportsServiceStore|SweepsStore|TasksStore|TriggersStore|TemplateTasksStore|CronTargetStore|ModelReviewStore|PlansStore|EnvValuesStore|ContextRecoveryStore|MgmtCardsStore|InterruptedCardsStore|CardStorage|AiSourceStore|InboxStore|ModelLedgerStore|MemoryProposalStore|AgentCallStore|AppPendingStore|ProblemReportStore|CronMarkStore|PlannedAgentStore|AgentEnvStore|ContextResetStore|MgmtCardStore|MemberStore|BudgetStore|UsageStore|ConnectionStore|AccountStore)\b(?![\w$])/g)].map((m) => m[1]!));
  const storeAt = (i: number) => toks[i]?.k === 'name'
    && (toks[i]!.v === 'store' || (names.has(toks[i]!.v) && !isMember(toks, i)));
  const receiverAt = (i: number) => storeAt(i)
    || (featureStores.has(toks[i]?.v ?? '') && isMember(toks, i) && storeAt(i - 2));
  /** A dotted path or single name that ends at one of those receivers. */
  const isStore = ([a, b]: [number, number]): boolean => {
    if (a >= b || !receiverAt(b - 1)) return false;
    for (let i = a; i < b - 1; i++) if ((i - a) % 2 === 0 ? toks[i]!.k !== 'name' : !['.', '?.'].includes(toks[i]!.v)) return false;
    return true;
  };
  /** A store at any depth of a pattern, or a feature store taken from it. */
  const takePattern = (patternTokens: Tok[], at: number, fromStore: boolean): void => {
    if (patternTokens[at]?.v !== '{' && patternTokens[at]?.v !== '[') return;
    for (const [a] of entries(patternTokens, at, closing(patternTokens, at))) {
      if (patternTokens[a]!.v === '...') continue;
      const { key, valueAt } = keyOf(patternTokens, a);
      const takesStore = key === 'store' || key === '' || (fromStore && featureStores.has(key));
      if (takesStore && patternTokens[valueAt]?.k === 'name') names.add(patternTokens[valueAt]!.v);
      else if (valueAt > a) takePattern(patternTokens, valueAt, takesStore);
    }
  };
  // esbuild erases parameter types. Read Store annotations on object bindings from the source tokens.
  const source = tokensOf(text);
  for (let at = 1; at < source.length; at++) {
    if (source[at]!.v !== '{' || !['(', ','].includes(source[at - 1]!.v)) continue;
    const end = closing(source, at);
    if (source[end + 1]?.v !== ':') continue;
    let type = end + 2;
    if (source[type + 1]?.v === '<' && ['Readonly', 'Pick', 'Omit', 'Partial', 'Required'].includes(source[type]!.v)) type += 2;
    if (['Store', 'BudgetStorage', 'MemberData', 'LedgerStorage', 'ProposalsStore', 'PeersStore', 'ConsultsStore', 'AgentAppsStore', 'PendingDropStore', 'OldPendingStore', 'ReportsServiceStore', 'SweepsStore', 'TasksStore', 'TriggersStore', 'TemplateTasksStore', 'CronTargetStore', 'ModelReviewStore', 'PlansStore', 'EnvValuesStore', 'ContextRecoveryStore', 'MgmtCardsStore', 'InterruptedCardsStore', 'CardStorage'].includes(source[type]?.v ?? '')) takePattern(source, at, true);
  }
  const decls = declarations(toks);
  for (const at of parameterTargets(toks)) takePattern(toks, at, false);
  let previousSize: number;
  do {
    previousSize = names.size;
    for (const { target, init: [a, b] } of decls) {
      const holdsStore = valuesOf(toks, a, b).some(isStore);
      if (toks[target]!.k === 'name') {
        if (holdsStore) names.add(toks[target]!.v);
      } else takePattern(toks, target, holdsStore);
    }
  } while (names.size !== previousSize);
  return receiverAt;
}

/**
 * In a file's code (its comments aside): calls of those methods on a store
 * (`store.x(`, `ctx.store.x(`, `store?.x(`, and on a name that holds one,
 * including its feature stores), and each reach past the Store's methods, through which
 * anything may change: its database (`rawDb(`) or a member by name
 * (`store['db']`, `store?.[k]`). A word in a string is not code.
 */
export function countStoreWrites(text: string, writes: string[]): number {
  const toks = tokensOf(transformSync(text, { loader: 'ts', legalComments: 'none', minifyWhitespace: true }).code);
  const receiverAt = storeReceivers(text, toks);
  const write = new Set(writes);
  let n = 0;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if (t.k !== 'name') continue;
    if (t.v === 'rawDb' && toks[i + 1]?.v === '(') { n++; continue; }
    if (!receiverAt(i)) continue;
    const next = toks[i + 1]?.v;
    if (next === '[' || (next === '?.' && toks[i + 2]?.v === '[')) { n++; continue; }
    if ((next === '.' || next === '?.') && write.has(toks[i + 2]?.v ?? '')
      && (toks[i + 3]?.v === '(' || (toks[i + 3]?.v === '?.' && toks[i + 4]?.v === '('))) n++;
  }
  return n;
}

/** Count resolved store methods even through imported aliases and indexed-access
 * types. The token pass still counts dynamic access and untyped receivers. */
export function projectStoreWrites(files: string[], writes: string[]): Array<[string, number]> {
  const api = new API();
  const writeNames = new Set(writes);
  try {
    const config = 'tsconfig.json';
    const project = api.updateSnapshot({ openProjects: [config] }).getProject(config);
    if (!project) throw new Error('TypeScript could not open ' + config);
    return files.map(file => {
      const source = project.program.getSourceFile(file);
      if (!source) throw new Error('TypeScript could not open ' + file);
      const calls: Array<{ name: Node; start: number; end: number }> = [];
      function visit(node: Node): void {
        if (isCallExpression(node)) {
          const access = node.expression;
          if (isPropertyAccessExpression(access) || isElementAccessExpression(access)) {
            const name = isPropertyAccessExpression(access) ? access.name
              // A key in quotes or in backticks with nothing in them: shares['reopenShare'], shares[`reopenShare`].
              : isStringLiteral(access.argumentExpression) || isNoSubstitutionTemplateLiteral(access.argumentExpression) ? access.argumentExpression : undefined;
            if (name && writeNames.has(name.text)) {
              calls.push({ name, start: access.expression.end, end: access.end });
            }
          }
        }
        node.forEachChild(visit);
      }
      visit(source);
      const symbols = project.checker.getSymbolAtLocation(calls.map(call => call.name));
      const resolved = calls.filter((_, i) => symbols[i]?.declarations.some(d => d.path.includes('/src/store/')));
      // Mask each counted member access, including its brackets, leaving the
      // receiver and arguments for the token pass to check for nested writes.
      let remaining = source.text;
      for (const { start, end } of resolved.sort((a, b) => b.end - a.end)) {
        remaining = remaining.slice(0, start) + '.__countedWrite' + remaining.slice(end);
      }
      return [file, resolved.length + countStoreWrites(remaining, writes)];
    });
  } finally { api.close(); }
}

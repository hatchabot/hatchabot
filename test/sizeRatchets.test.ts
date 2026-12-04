import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { transformSync } from 'esbuild';
import { readPage } from '../scripts/page-source.mjs';

/**
 * Ceilings that keep the restructuring from losing ground (HB-0804). Each
 * count may only fall. The test fails above its ceiling, and also below it:
 * the pull request that lowers a count records the new ceiling here, so
 * nothing can creep back.
 */
const CEILING = {
  /** Routes registered in src/api/routes.ts. A new route goes in a feature file, like src/api/agents/inspectRoutes.ts. */
  routesInRoutesTs: 0,
  /** `req.body as` casts in src/api/. Parse the body with a zod schema instead (HB-0814). */
  bodyCastsInApi: 0,
  /** Inline `on…=` handlers in web/index.html: none since HB-0810. Name an action with data-on-<event> (onAction() in a script). */
  inlineHandlersInPage: 0,
  /**
   * Calls in src/api/ (every folder, comments aside) of a Store method that
   * changes something (storeWriteMethods, below), and every reach past the
   * Store's methods (`rawDb(`, `store[…]`), HB-1621. A route asks who it is,
   * reads its body and words the answer; a change of state is an operation of
   * the feature's service in src/orchestrator/, under the agent's reservation
   * when it has more than one step.
   */
  storeWritesInApi: 106,
  /**
   * Maps of promises in src/ outside src/util/: a `Map<…, Promise<…>>` type written anywhere (a `new Map<…>`, a
   * declaration's or a field's type, a return type), once per declaration. A run under way per key, shared, is a
   * `coalescer()` (src/util/queues.ts, HB-1622).
   */
  promiseMapsInSrc: 7,
  /**
   * Lines of `registerRoutes`'s body in src/api/routes.ts, its comments
   * included (HB-1619). It builds the services and registers the route
   * files; a rule, a cache or a timer of a feature is the feature's service
   * in src/orchestrator/, or a small new one there.
   */
  registerRoutesLines: 1460,
  /**
   * Declarations at the top of `registerRoutes`'s body (esbuild's printing,
   * so its comments aside) that are not wiring (HB-1619): every `const`,
   * `let` or `function` except a service built (`const x = createX(…)`, or
   * `const x = late.fill('x', createX(…))` when it fills its named port), its
   * parts named (`const { a, b } = x.part;`) and the context (`const ctx`).
   * A helper, a Map, a constant or a deps object counts: it belongs to a
   * service, which the root only builds.
   */
  rootDeclarations: 36,
  /**
   * Names `registerRoutes` uses above their own declaration (inside a
   * closure, which runs later), comments and strings aside (HB-1619). Each is
   * a service handed a function that reads a const not yet set: one called
   * while its service is built throws only at boot. Build the leaf services
   * first; a real cycle is a named port (`later.x`, src/api/latePorts.ts),
   * filled where the later service is built.
   */
  rootForwardRefs: 0,
  /**
   * `app as unknown as` casts in src/api/ (HB-1619): a value stashed on, or
   * read from, Fastify's instance. Pass it to the code that needs it (a
   * service's deps, the RouteContext, or the handle registerRoutes returns).
   */
  appCastsInApi: 0,
};

/**
 * A Store method changes something when the first word of its name is one of
 * these (`setAgentState`, `insertChannel`, `deleteDiscordBot`, `markInviteRedeemed`,
 * `settleConnectionCleanup`, `transact`…), or when its own code writes rows
 * (WRITE_SQL: `connectionCleanupFailed`, a token lookup that stamps its last
 * use). The names and the code are read from src/store/store.ts itself, so a
 * new method is counted with nothing to add here.
 */
const STORE_WRITE_VERBS = new Set([
  'set', 'add', 'insert', 'upsert', 'update', 'replace', 'put', 'save', 'delete', 'remove', 'drop', 'prune',
  'clear', 'revoke', 'release', 'expire', 'retire', 'scrub', 'sweep', 'mark', 'record', 'note', 'bump',
  'touch', 'bind', 'unbind', 'attach', 'detach', 'claim', 'adopt', 'absorb', 'move', 'rename', 'sort', 'open',
  'close', 'reopen', 'resolve', 'dismiss', 'hide', 'forget', 'give', 'pin', 'disown', 'confirm', 'commit',
  'create', 'ensure', 'spend', 'advance', 'restore', 'recover', 'reactivate', 'rebase', 'resume', 'retag',
  'finish', 'transact', 'fail', 'settle',
]);
/** SQL that changes rows, in a Store method's own code (its comments aside). */
const WRITE_SQL = /\b(?:INSERT|UPDATE|DELETE|REPLACE)\b/;
/** Reads whose first word is one of those verbs. */
const STORE_READS = new Set(['openBudgetPauses', 'spendAlertState']);

const read = (p: string) => readFileSync(p, 'utf8');

function countRoutes(text: string): number {
  return text.match(/\bapp\.(get|post|put|patch|delete|head|options|all|route)\b/g)?.length ?? 0;
}
function countBodyCasts(text: string): number {
  return text.match(/\breq\.body\s+as\b/g)?.length ?? 0;
}
/** An inline handler attribute, in markup or in a string the script builds markup from. */
function countInlineHandlers(text: string): number {
  return text.match(/\bon[a-z]+=\\?["']/g)?.length ?? 0;
}

/**
 * Maps whose values are promises, by their written type: `new Map<K, Promise<V>>()`, `x: Map<K, Promise<V>>`, a
 * return type. A declaration that writes the type twice (`x: Map<K, Promise<V>> = new Map<K, Promise<V>>()`) is one.
 */
function countPromiseMaps(text: string): number {
  let n = 0, lastEnd = -1;
  for (const m of text.matchAll(/\bMap</g)) {
    const start = m.index!;
    let depth = 1, i = start + m[0].length, comma = -1;
    for (; i < text.length && depth; i++) {
      const c = text[i];
      if (c === '<') depth++;
      else if (c === '>' && text[i - 1] !== '=') depth--;
      else if (c === ',' && depth === 1 && comma < 0) comma = i;
    }
    if (comma < 0 || !/^\s*Promise\s*</.test(text.slice(comma + 1, i - 1))) continue;
    const sameDeclaration = lastEnd >= 0 && /^\s*=\s*new\s+$/.test(text.slice(lastEnd, start));
    lastEnd = i;
    if (!sameDeclaration) n++;
  }
  return n;
}

/** Every .ts file under src/, outside src/util/ (where the coalescer itself keeps one). */
function srcFiles(dir = 'src'): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? (join(dir, e.name) === join('src', 'util') ? [] : srcFiles(join(dir, e.name))) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []);
}

/** Every .ts file under src/api/, its folders included (HB-0874). */
function apiFiles(dir = 'src/api'): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? apiFiles(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []);
}

/**
 * TypeScript source as code alone: types, comments and line breaks gone, by
 * esbuild's own parser, so a `//` in a string or a regex is kept and a call
 * named in a comment is not counted.
 */
function codeOf(source: string): string {
  return transformSync(source, { loader: 'ts', legalComments: 'none', minifyWhitespace: true }).code;
}

/**
 * The Store's methods that change something: each method of the Store class
 * in src/store/store.ts named for a write verb, or whose own code runs
 * WRITE_SQL. A method is cut from esbuild's printing of the class (a member
 * two spaces in, from its line to the next member's), then read as code alone.
 */
function storeWriteMethods(storeSource: string): string[] {
  const printed = transformSync(storeSource, { loader: 'ts', legalComments: 'none' }).code;
  const start = printed.indexOf('class Store {');
  const cls = printed.slice(start, printed.indexOf('\n}\n', start));
  const heads = [...cls.matchAll(/^ {2}(?:async |static |get |set )*\*?([a-zA-Z_]\w*)\(/gm)];
  const writes = new Set<string>();
  heads.forEach((m, i) => {
    const name = m[1]!;
    if (name === 'constructor' || STORE_READS.has(name)) return;
    const named = STORE_WRITE_VERBS.has(name.match(/^[a-z]+/)?.[0] ?? '');
    // Read alone, a private member it uses (#x) is renamed, being declared elsewhere in the class.
    const member = cls.slice(m.index, heads[i + 1]?.index ?? cls.length).replace(/#(?=[a-zA-Z_])/g, '_');
    if (named || WRITE_SQL.test(codeOf(`class M {${member}}`))) writes.add(name);
  });
  return [...writes];
}
/**
 * In a file's code (its comments aside): calls of those methods on the store
 * (`store.x(`, `ctx.store.x(`, `store?.x(`), and each reach past the Store's
 * methods, through which anything may change: its database (`rawDb(`) or a
 * member by name (`store['db']`, `store?.[k]`).
 */
function countStoreWrites(text: string, writes: string[]): number {
  const code = codeOf(text);
  const calls = new RegExp(`\\bstore\\s*\\??\\.\\s*(?:${writes.join('|')})\\s*(?:\\?\\.)?\\(`, 'g');
  const past = /\brawDb\s*\(|\bstore\s*(?:\?\.)?\s*\[/g;
  return (code.match(calls)?.length ?? 0) + (code.match(past)?.length ?? 0);
}

/**
 * `registerRoutes` in src/api/routes.ts: its body's lines as written, and
 * its body as esbuild prints it (comments gone, two spaces per level, one
 * statement per line), cut from its first line to the `}` that ends it.
 */
function registerRoutesOf(source: string): { lines: number; printed: string[] } {
  const lines = source.split('\n');
  const start = lines.findIndex((l) => /^export async function registerRoutes\(/.test(l));
  const end = lines.findIndex((l, i) => i > start && l === '}');
  const printed = transformSync(source, { loader: 'ts', legalComments: 'none' }).code;
  const at = printed.indexOf('async function registerRoutes(');
  return { lines: start < 0 || end < 0 ? 0 : end - start - 1, printed: printed.slice(at, printed.indexOf('\n}\n', at)).split('\n') };
}
/** A declaration at the top of the body (two spaces in), and which of them are wiring (see rootDeclarations). */
const TOP_DECLARATION = /^ {2}(?:const|let|var|function|async function|class) /;
const WIRING = [/^ {2}const \w+ = (?:late\.fill\("\w+", )?create[A-Z]\w*\(/, /^ {2}const \{[^}]*\} = [\w.]+;$/, /^ {2}const ctx = /];
function rootDeclarations(printed: string[]): string[] {
  return printed.filter((l) => TOP_DECLARATION.test(l) && !WIRING.some((re) => re.test(l))).map((l) => l.trim().slice(0, 80));
}
/**
 * The names declared at the top of the body that a line above their
 * declaration uses: as a name, not a member (`.x`) or a key (`x:`), with
 * comments and string literals blanked first.
 */
function rootForwardRefs(printed: string[]): string[] {
  const body = printed.join('\n').replace(/\/\*[\s\S]*?\*\//g, '').split('\n')
    .map((l) => (/^\s*\/\//.test(l) ? '' : l.replace(/"(?:[^"\\\n]|\\.)*"/g, '""')));
  const declared = new Map<string, number>();
  body.forEach((l, i) => {
    const m = /^ {2}(?:const|let|var) (?:(\w+)|\{([^}]*)\})/.exec(l);
    if (!m) return;
    for (const n of m[1] ? [m[1]] : m[2]!.split(',').map((x) => x.trim().split(':').pop()!.trim()).filter(Boolean)) declared.set(n, i);
  });
  const out: string[] = [];
  for (const [n, at] of declared) {
    const use = new RegExp(`(?<![\\w$.])${n}(?![\\w$])(?!\\s*:(?!:))`);
    if (body.slice(0, at).some((l) => use.test(l))) out.push(n);
  }
  return out;
}
function countAppCasts(text: string): number {
  return text.match(/\bapp\s+as\s+unknown\s+as\b/g)?.length ?? 0;
}

const HOW = 'A ceiling in test/sizeRatchets.test.ts.';

describe('size ratchets', () => {
  it('counts each form it is meant to', () => {
    expect(countRoutes(`app.get('/a', h); app.post<{ Body: X }>('/b', h); app.delete('/c', h); this.app.getX`)).toBe(3);
    expect(countBodyCasts(`const b = req.body as { a: string }; const c = (req.body as X).y; req.bodyAs`)).toBe(2);
    expect(countInlineHandlers(`<button onclick="go()">x</button> '<i onchange=\\"f()\\">' el.onclick = f; json="x"`)).toBe(2);
    const writes = storeWriteMethods(read('src/store/store.ts'));
    for (const w of ['setAgentState', 'insertChannel', 'replaceChannelRow', 'deleteDiscordBot', 'upsertDiscordBot', 'transact', 'bindMemberIdentity', 'expireInvitesFor',
      'settleConnectionCleanup', 'settleDataSourceRemoval', 'connectionCleanupFailed', 'agentForCallToken']) expect(writes).toContain(w);
    for (const r of ['getChannelForAgent', 'listChannelsForAgent', 'findAgentUsingAccount', 'ownerPrefs', 'openBudgetPauses', 'spendAlertState', 'memberIdentities', 'rateCounts', 'rawDb', 'constructor']) expect(writes).not.toContain(r);
    expect(countStoreWrites(`store.setAgentState(a, 'X'); ctx.store.insertChannel({}); store?.transact(() => 1); store.getAgent(a); secrets.delete(r); pendingStore.create()`, writes)).toBe(3);
    // Comments aside, a // in a string or a regex kept; the database and members by name are reaches past the methods.
    expect(countStoreWrites(`// store.setAgentState(a)\n/* store.insertChannel({}) */ const u: string = 'http://x'; const re = /["']\\//; store.deleteChannelForAgent(a);`, writes)).toBe(1);
    expect(countStoreWrites(`adminAccounts(store.rawDb(), m); store['db'].prepare(q); ctx.store?.['db']; restore[0]; stores[1]`, writes)).toBe(3);
    expect(countPromiseMaps(`const a = new Map<string, Promise<Agent>>(); const b = new Map<number, Promise<void>>();
      const c = new Map<string, { p: Promise<X> }>(); const d = new Map<string, Array<Promise<void>>>(); const e = coalescer<Agent>();`)).toBe(2);
    expect(countPromiseMaps([
      'interface S { sweeping: Map<string, Promise<unknown>>; sizes: Map<string, number> }',
      'const m: Map<string, Promise<X>> = new Map<string, Promise<X>>();',
      'const f = (): Map<string, Promise<void>> => new Map();',
      'const g = new Map<\n  string,\n  Promise<Set<string> | undefined>\n>();',
      'const h = new Map<string, (x: number) => Promise<void>>(); const w = new WeakMap<object, Promise<X>>(); const r: ReadonlyMap<string, Promise<X>> = r0;',
    ].join('\n'))).toBe(4);
  });

  it('reads registerRoutes as its rules mean (HB-1619)', () => {
    const src = [
      'export async function registerRoutes(app: A, deps: D): Promise<H> {',
      '  // a comment, and a string naming later',
      '  const early = createEarly({ later: () => later.go(), note: "later" });',
      '  const { go } = early.part;',
      '  const cache = new Map<string, number>();',
      '  const helper = (x: number) => x + 1;',
      '  const later = createLater({ early, helper, key: early.later });',
      '  const ctx: Ctx = { early, later };',
      '  return { stop: () => cache.clear() };',
      '}',
    ].join('\n');
    const { lines, printed } = registerRoutesOf(src);
    expect(lines).toBe(8);
    expect(rootDeclarations(printed)).toEqual(['const cache = /* @__PURE__ */ new Map();', 'const helper = (x) => x + 1;']);
    expect(rootForwardRefs(printed)).toEqual(['later']);
    expect(countAppCasts('(app as unknown as { x?: 1 }).x = 1; const h = app as unknown as {}; (b as unknown as C)')).toBe(2);
  });

  it('reads every file src/api/routes.ts imports, in the folders of src/api/ too (HB-0874)', () => {
    const scanned = new Set(apiFiles());
    const imported = [...read('src/api/routes.ts').matchAll(/from '\.\/([\w/]+)\.js'/g)].map((m) => join('src/api', `${m[1]}.ts`));
    expect(imported.length).toBeGreaterThan(30);
    expect(imported.filter((f) => !scanned.has(f))).toEqual([]);
  });

  it('src/api/routes.ts registers no more routes than its ceiling', () => {
    const n = countRoutes(read('src/api/routes.ts'));
    expect(n, `${HOW} Put a new route in a feature file (registerXRoutes(app, ctx: RouteContext), the pattern of src/api/agents/inspectRoutes.ts), not in registerRoutes.`)
      .toBeLessThanOrEqual(CEILING.routesInRoutesTs);
    expect(n, `${HOW} Routes moved out: lower routesInRoutesTs to ${n}.`).toBe(CEILING.routesInRoutesTs);
  });

  it('src/api/ casts no more request bodies than its ceiling', () => {
    const n = apiFiles().reduce((sum, f) => sum + countBodyCasts(read(f)), 0);
    expect(n, `${HOW} Parse the body with a zod schema (zodMessage in src/api/routeContext.ts words the error).`)
      .toBeLessThanOrEqual(CEILING.bodyCastsInApi);
    expect(n, `${HOW} Casts replaced: lower bodyCastsInApi to ${n}.`).toBe(CEILING.bodyCastsInApi);
  });

  it('src/api/ makes no more store writes than its ceiling (HB-1621)', () => {
    const writes = storeWriteMethods(read('src/store/store.ts'));
    const perFile = apiFiles().map((f) => [f, countStoreWrites(read(f), writes)] as const).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
    const n = perFile.reduce((sum, [, k]) => sum + k, 0);
    const where = perFile.map(([f, k]) => `${k} ${f}`).join(', ');
    expect(n, `${HOW} A change of state belongs to the feature's service in src/orchestrator/ (an operation the route asks, under the agent's reservation when it has more than one step), not to a route handler. Now: ${where}`)
      .toBeLessThanOrEqual(CEILING.storeWritesInApi);
    expect(n, `${HOW} Store writes moved out of src/api/: lower storeWritesInApi to ${n}. Now: ${where}`).toBe(CEILING.storeWritesInApi);
  });

  it('src/ keeps no more Maps of promises than its ceiling (HB-1622)', () => {
    const files = srcFiles();
    expect(files).toContain(join('src', 'orchestrator', 'lifecycle', 'rebuildQueue.ts'));
    expect(files.some((f) => f.startsWith(join('src', 'util')))).toBe(false);
    const n = files.reduce((sum, f) => sum + countPromiseMaps(read(f)), 0);
    expect(n, [
      `${HOW} A Map<…, Promise<…>> was added.`,
      'A run under way per key that everyone asking meanwhile shares is a coalescer() (src/util/queues.ts): it forgets the run as it settles, and only if it is still the key\'s.',
      'A memo of promises kept for one call inside one function is fine but counted: hand the one memo down (as sharedConfigCheck hands `seen` to sharedAppConflicts) rather than declaring another, or keep the settled values instead of the promises.',
    ].join('\n')).toBeLessThanOrEqual(CEILING.promiseMapsInSrc);
    expect(n, `${HOW} Maps of promises gone: lower promiseMapsInSrc to ${n}.`).toBe(CEILING.promiseMapsInSrc);
  });

  it('registerRoutes is no longer than its ceiling, and declares no more than its ceiling besides wiring (HB-1619)', () => {
    const { lines, printed } = registerRoutesOf(read('src/api/routes.ts'));
    expect(lines, `${HOW} registerRoutes builds the services and registers the route files: a feature's rules, caches and timers are its service's, in src/orchestrator/.`)
      .toBeLessThanOrEqual(CEILING.registerRoutesLines);
    expect(lines, `${HOW} registerRoutes is shorter: lower registerRoutesLines to ${lines}.`).toBe(CEILING.registerRoutesLines);
    const decls = rootDeclarations(printed);
    expect(decls.length, `${HOW} A helper, a Map, a constant or a deps object at the top of registerRoutes belongs to a service (src/orchestrator/), which the root only builds. Now: ${decls.join(' | ')}`)
      .toBeLessThanOrEqual(CEILING.rootDeclarations);
    expect(decls.length, `${HOW} Declarations moved out of registerRoutes: lower rootDeclarations to ${decls.length}.`).toBe(CEILING.rootDeclarations);
  });

  it('registerRoutes names no more consts above their declaration than its ceiling (HB-1619)', () => {
    const names = rootForwardRefs(registerRoutesOf(read('src/api/routes.ts')).printed);
    expect(names.length, `${HOW} A service built with a function that reads a const declared further down throws at boot if it calls it while it is built. Build the leaf services first; pass a real cycle as a named port (latePorts in src/api/routes.ts). Now: ${names.join(', ')}`)
      .toBeLessThanOrEqual(CEILING.rootForwardRefs);
    expect(names.length, `${HOW} Fewer names used above their declaration: lower rootForwardRefs to ${names.length}. Now: ${names.join(', ')}`).toBe(CEILING.rootForwardRefs);
  });

  it('src/api/ stashes no more values on Fastify\'s instance than its ceiling (HB-1619)', () => {
    const perFile = apiFiles().map((f) => [f, countAppCasts(read(f))] as const).filter(([, n]) => n > 0);
    const n = perFile.reduce((sum, [, k]) => sum + k, 0);
    const where = perFile.map(([f, k]) => `${k} ${f}`).join(', ');
    expect(n, `${HOW} Pass the value to the code that needs it (a service's deps, the RouteContext, or the handle registerRoutes returns), not on the app. Now: ${where}`)
      .toBeLessThanOrEqual(CEILING.appCastsInApi);
    expect(n, `${HOW} Casts removed: lower appCastsInApi to ${n}. Now: ${where}`).toBe(CEILING.appCastsInApi);
  });

  it('web/index.html has no more inline handlers than its ceiling', () => {
    const n = countInlineHandlers(readPage('web/index.html'));
    expect(n, `${HOW} Inline handlers keep 'unsafe-inline' in the page's script policy (HB-0812); name an action with data-on-<event> (onAction() in a script).`)
      .toBeLessThanOrEqual(CEILING.inlineHandlersInPage);
    expect(n, `${HOW} Handlers replaced: lower inlineHandlersInPage to ${n}.`).toBe(CEILING.inlineHandlersInPage);
  });
});

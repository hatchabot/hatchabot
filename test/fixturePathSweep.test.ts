/**
 * HB-1915: a test that gives a child (or itself) a PATH builds the folders
 * on it that it made only through test/helpers/scriptEnv.ts: fixtureBin,
 * fixtureToolPath, cliScriptPath, pathEntry, systemPathWithout, fixtureShell.
 * Each gives one PATH entry: a folder the test made under its own temp
 * folder, which has no `:` (test/support/tempFolder.ts), or for one whose
 * path has a `:` a link to it that the fixture's teardown removes, checked
 * by running a command there by its name. A raw temp folder on PATH split in two under a
 * TMPDIR such as /tmp/hb:tmp: the shims were no longer found, and the script
 * under test ran the machine's own systemctl, curl, npm or docker (from
 * /usr/bin:/bin after them, or the runner's PATH).
 *
 * The sweep reads every source file under test/, helpers included, and
 * follows each value given as a PATH back to where it was made: through
 * variables, destructuring, object fields and later writes to them, a
 * function's returns, the arguments every call of a function (or of a
 * world's method) passes for its parameter, the rows of an it.each table,
 * and imports from other test files. Where a process is started
 * (node:child_process), the environment it is given, merged from all that is
 * spread into it, must hold such a PATH or none. A shell's text (a shim, a
 * command line) may set PATH only from such a folder, the PATH it had, or a
 * variable the files give only such folders. What it cannot follow, it
 * reports.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, posix, resolve } from 'node:path';
import { parseSync } from 'rolldown/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fixtureBin, pathEntry } from './helpers/scriptEnv.js';
import { ownTempFolder } from './support/tempFolder.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Node = any;
type Key = string | number;
interface Mod { file: string; src: string; program: Node; parent: Map<Node, Node> }
type Binding =
  | { kind: 'var'; mod: Mod; declarator: Node; path: Key[]; defaults: Node[]; id: Node }
  | { kind: 'forOf'; mod: Mod; stmt: Node; path: Key[]; id: Node }
  | { kind: 'param'; mod: Mod; fn: Node; index: number; path: Key[]; defaults: Node[]; id: Node }
  | { kind: 'fn'; mod: Mod; fn: Node; id: Node }
  | { kind: 'import'; mod: Mod; source: string; imported: string; id: Node }
  | { kind: 'other'; mod: Mod; id: Node };

/** The helpers module, and what each of its exports gives that may stand on a PATH. */
export const HELPERS = 'test/helpers/scriptEnv.ts';
/** Exports whose value is a folder (or folders) fit for PATH, or a system folder's file. */
const MAKES_ENTRY = new Set(['fixtureBin', 'fixtureToolPath', 'cliScriptPath', 'pathEntry', 'systemPathWithout', 'systemTool']);
/** Exports that give an object with a PATH in it: the field's path in their result. */
const GIVES_PATH: Record<string, Key[]> = { fixtureShell: ['env', 'PATH'], readerOptions: ['env', 'PATH'], scriptEnv: ['PATH'] };
/** Exports that give back variables with no PATH among them (refusing one that has it). */
const NO_PATH = new Set(['pathFree']);
/** This file: its sources for the sweep's own cases are text, not commands a shell runs. */
const SELF = 'test/fixturePathSweep.test.ts';
const PATH_FUNCTIONS = new Set(['join', 'resolve', 'dirname', 'normalize', 'basename']);
const TEXT_METHODS = new Set(['join', 'replace', 'replaceAll', 'trim', 'trimEnd', 'trimStart', 'slice', 'concat', 'toString', 'filter']);
const WRAPPERS = new Set(['ParenthesizedExpression', 'TSAsExpression', 'TSNonNullExpression', 'TSSatisfiesExpression', 'TSTypeAssertion', 'ChainExpression', 'AwaitExpression', 'TSInstantiationExpression']);
const FUNCTIONS = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
/** node:child_process's calls that start a process with an environment of options. */
const LAUNCHERS = new Set(['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork']);

const isNode = (v: unknown): v is Node => typeof v === 'object' && v !== null && typeof (v as { type?: unknown }).type === 'string';
function children(n: Node): Node[] {
  const out: Node[] = [];
  for (const k of Object.keys(n)) {
    if (k === 'parent') continue;
    const v = n[k];
    if (Array.isArray(v)) { for (const x of v) if (isNode(x)) out.push(x); } else if (isNode(v)) out.push(v);
  }
  return out;
}
function walk(n: Node, visit: (n: Node, parent: Node | undefined) => void, parent?: Node) {
  visit(n, parent);
  for (const c of children(n)) walk(c, visit, n);
}
const keyName = (k: Node): string | undefined => k?.type === 'Identifier' ? k.name : (k?.type === 'Literal' && typeof k.value === 'string' ? k.value : undefined);
const unwrap = (n: Node): Node => (n && WRAPPERS.has(n.type) ? unwrap(n.expression ?? n.argument) : n);

/**
 * Every place under `files` (path → source) where a PATH is given whose
 * folders do not all come from the helpers, as `file:line: value`.
 */
export function rawPaths(files: Record<string, string>): string[] {
  const mods = new Map<string, Mod>();
  for (const [file, src] of Object.entries(files)) {
    const parsed = parseSync(file, src);
    if (parsed.errors.length) throw new Error(`Could not parse ${file}: ${parsed.errors[0]!.message}`);
    const parent = new Map<Node, Node>();
    walk(parsed.program, (n, p) => { if (p) parent.set(n, p); });
    mods.set(file, { file, src, program: parsed.program, parent });
  }

  function resolveModule(from: string, spec: string): Mod | undefined {
    if (!spec.startsWith('.')) return undefined;
    const base = posix.join(posix.dirname(from), spec).replace(/\.(m|c)?js$/, '');
    for (const ext of ['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs', '/index.ts']) {
      const m = mods.get(base + ext) ?? mods.get(posix.join(posix.dirname(from), spec));
      if (m) return m;
    }
    return undefined;
  }

  /** Where `name` is bound in `pattern`: the path of fields and indices to it, and the defaults on the way. */
  function bindsAt(pattern: Node, name: string, path: Key[] = [], defaults: Node[] = []): { path: Key[]; defaults: Node[] } | undefined {
    if (!pattern) return undefined;
    switch (pattern.type) {
      case 'Identifier': return pattern.name === name ? { path, defaults } : undefined;
      case 'AssignmentPattern': return bindsAt(pattern.left, name, path, [...defaults, pattern.right]);
      case 'TSParameterProperty': return bindsAt(pattern.parameter, name, path, defaults);
      case 'RestElement': return bindsAt(pattern.argument, name, [...path, '…'], defaults);
      case 'ObjectPattern':
        for (const p of pattern.properties) {
          if (p.type === 'RestElement') { const r = bindsAt(p.argument, name, [...path, '…'], defaults); if (r) return r; continue; }
          const k = p.computed ? '…' : keyName(p.key) ?? '…';
          const r = bindsAt(p.value, name, [...path, k], defaults);
          if (r) return r;
        }
        return undefined;
      case 'ArrayPattern':
        for (let i = 0; i < pattern.elements.length; i++) {
          const r = bindsAt(pattern.elements[i], name, [...path, i], defaults);
          if (r) return r;
        }
        return undefined;
      default: return undefined;
    }
  }

  function declaredIn(mod: Mod, statements: Node[], name: string): Binding | undefined {
    for (const raw of statements) {
      const s = raw.type === 'ExportNamedDeclaration' && raw.declaration ? raw.declaration : raw;
      if (s.type === 'VariableDeclaration') {
        for (const d of s.declarations) {
          const at = bindsAt(d.id, name);
          if (at) return { kind: 'var', mod, declarator: d, ...at, id: d.id };
        }
      } else if (s.type === 'FunctionDeclaration' && s.id?.name === name) {
        return { kind: 'fn', mod, fn: s, id: s.id };
      } else if (s.type === 'ClassDeclaration' && s.id?.name === name) {
        return { kind: 'other', mod, id: s.id };
      } else if (s.type === 'ImportDeclaration') {
        for (const sp of s.specifiers) {
          if (sp.local.name !== name) continue;
          const imported = sp.type === 'ImportSpecifier' ? keyName(sp.imported)! : sp.type === 'ImportDefaultSpecifier' ? 'default' : '*';
          return { kind: 'import', mod, source: s.source.value, imported, id: sp.local };
        }
      }
    }
    return undefined;
  }

  /** The binding `name` has where `at` is. */
  function lookup(mod: Mod, at: Node, name: string): Binding | undefined {
    for (let n = mod.parent.get(at), from = at; n; from = n, n = mod.parent.get(n)) {
      let found: Binding | undefined;
      switch (n.type) {
        case 'Program': case 'BlockStatement': case 'StaticBlock': found = declaredIn(mod, n.body, name); break;
        case 'SwitchStatement': found = declaredIn(mod, n.cases.flatMap((c: Node) => c.consequent), name); break;
        case 'ForStatement': if (n.init?.type === 'VariableDeclaration') found = declaredIn(mod, [n.init], name); break;
        case 'ForOfStatement': case 'ForInStatement':
          if (n.left.type === 'VariableDeclaration' && from !== n.right) {
            const at2 = bindsAt(n.left.declarations[0].id, name);
            if (at2) found = { kind: 'forOf', mod, stmt: n, path: at2.path, id: n.left.declarations[0].id };
          }
          break;
        case 'CatchClause': if (bindsAt(n.param, name)) found = { kind: 'other', mod, id: n.param }; break;
        case 'FunctionDeclaration': case 'FunctionExpression': case 'ArrowFunctionExpression':
          for (let i = 0; i < n.params.length && !found; i++) {
            const at2 = bindsAt(n.params[i], name);
            if (at2) found = { kind: 'param', mod, fn: n, index: i, ...at2, id: n.params[i] };
          }
          if (!found && n.type === 'FunctionExpression' && n.id?.name === name) found = { kind: 'fn', mod, fn: n, id: n.id };
          break;
      }
      if (found) return found;
    }
    return undefined;
  }

  /** The binding `name` exported from `mod` has. */
  function exported(mod: Mod, name: string): Binding | undefined {
    for (const s of mod.program.body) {
      if (s.type === 'ExportNamedDeclaration') {
        if (s.declaration) {
          const b = declaredIn(mod, [s.declaration], name);
          if (b) return b;
        }
        for (const sp of s.specifiers ?? []) {
          if (keyName(sp.exported) !== name) continue;
          if (s.source) { const m = resolveModule(mod.file, s.source.value); return m ? exported(m, keyName(sp.local)!) : undefined; }
          return declaredIn(mod, mod.program.body, keyName(sp.local)!);
        }
      }
    }
    return undefined;
  }

  /** An import's binding, followed to what its module exports; undefined when it is not one of these files'. */
  function follow(b: Binding | undefined): Binding | undefined {
    for (let i = 0; b?.kind === 'import' && i < 16; i++) {
      const m = resolveModule(b.mod.file, b.source);
      if (!m || m.file === HELPERS) return b;
      b = exported(m, b.imported);
    }
    return b;
  }

  const sameBinding = (a: Binding | undefined, b: Binding) => !!a && a.kind === b.kind && a.mod === b.mod && a.id === b.id;
  /** Each module's identifiers that may name a binding (not a field's name), by name. */
  const named = new Map<string, Array<{ mod: Mod; node: Node }>>();
  for (const mod of mods.values()) {
    walk(mod.program, (n, p) => {
      if (n.type !== 'Identifier') return;
      if (p?.type === 'MemberExpression' && p.property === n && !p.computed) return;
      if (p?.type === 'Property' && p.key === n && !p.shorthand) return;
      if (p && (p.type === 'ImportSpecifier' || p.type === 'ExportSpecifier')) return;
      const list = named.get(n.name) ?? [];
      list.push({ mod, node: n });
      named.set(n.name, list);
    });
  }
  /**
   * The names binding `b` may go by in the files: its own, and what imports and
   * exports of a name it goes by call it, again and again (a helper re-exported
   * under another name, then imported). More names than it has only cost time:
   * each use found by a name is checked to be this binding.
   */
  function namesOf(b: Binding): Set<string> {
    const out = new Set<string>(b.id.type === 'Identifier' ? [b.id.name] : []);
    for (let grew = true; grew;) {
      grew = false;
      const add = (name: string | undefined) => { if (name !== undefined && !out.has(name)) { out.add(name); grew = true; } };
      for (const mod of mods.values()) {
        for (const s of mod.program.body) {
          if (s.type === 'ImportDeclaration') for (const sp of s.specifiers) { if (sp.type === 'ImportSpecifier' && out.has(keyName(sp.imported)!)) add(sp.local.name); }
          if (s.type === 'ExportNamedDeclaration') for (const sp of s.specifiers ?? []) { if (out.has(keyName(sp.local)!)) add(keyName(sp.exported)); }
        }
      }
    }
    return out;
  }
  /**
   * Whether what `mod` exports may be used where no name of it shows: a
   * namespace or default import of it, an `export *` of it, or an `import()` of it.
   * A function there may be called with anything.
   */
  let opaqueMods: Set<Mod> | undefined;
  function opaque(mod: Mod): boolean {
    if (!opaqueMods) {
      const found = new Set<Mod>();
      for (const m of mods.values()) {
        walk(m.program, (n) => {
          const from = n.type === 'ImportDeclaration' || n.type === 'ExportAllDeclaration' || n.type === 'ImportExpression' ? n.source : undefined;
          // An import() of a path made at run time is not followed (none is of a test file).
          const to = from?.type === 'Literal' && typeof from.value === 'string' ? resolveModule(m.file, from.value) : undefined;
          if (!to) return;
          if (n.type !== 'ImportDeclaration' || n.specifiers.some((sp: Node) => sp.type !== 'ImportSpecifier')) found.add(to);
        });
      }
      opaqueMods = found;
    }
    return opaqueMods.has(mod);
  }
  /** Every identifier in the files that names binding `b` (its declaration aside), with its module. */
  const usesCache = new Map<Node, Array<{ mod: Mod; node: Node }>>();
  function usesOf(b: Binding): Array<{ mod: Mod; node: Node }> {
    const cached = usesCache.get(b.id);
    if (cached) return cached;
    const out: Array<{ mod: Mod; node: Node }> = [];
    for (const name of namesOf(b)) {
      for (const use of named.get(name) ?? []) {
        if (use.node === b.id) continue;
        const local = lookup(use.mod, use.node, name);
        if (sameBinding(local, b) || sameBinding(follow(local), b)) out.push(use);
      }
    }
    usesCache.set(b.id, out);
    return out;
  }

  /** The function a call's callee names, when the files hold it. */
  function functionOf(mod: Mod, callee: Node): { mod: Mod; fn: Node } | undefined {
    callee = unwrap(callee);
    if (FUNCTIONS.has(callee.type)) return { mod, fn: callee };
    if (callee.type !== 'Identifier') return undefined;
    const b = follow(lookup(mod, callee, callee.name));
    if (b?.kind === 'fn') return { mod: b.mod, fn: b.fn };
    if (b?.kind === 'var' && b.path.length === 0 && b.declarator.init && FUNCTIONS.has(unwrap(b.declarator.init).type)) return { mod: b.mod, fn: unwrap(b.declarator.init) };
    return undefined;
  }

  /** The functions the value at `path` within `node` may be, or undefined when the files do not say. */
  function functionsAt(mod: Mod, node: Node, path: Key[], depth = 0): Array<{ mod: Mod; fn: Node }> | undefined {
    node = unwrap(node);
    if (!node || depth > 16) return undefined;
    if (FUNCTIONS.has(node.type)) return path.length === 0 ? [{ mod, fn: node }] : undefined;
    if (node.type === 'Identifier') {
      const b = follow(lookup(mod, node, node.name));
      if (b?.kind === 'fn' && path.length === 0) return [{ mod: b.mod, fn: b.fn }];
      if (b?.kind === 'param') {
        // What every call passes there.
        const calls = assignmentsOf(b).length ? undefined : callsOf(b.mod, b.fn);
        if (!calls) return undefined;
        const all: Array<{ mod: Mod; fn: Node }> = [];
        for (const c of calls) {
          const arg = c.call.arguments[b.index];
          const got = arg && arg.type !== 'SpreadElement' ? functionsAt(c.mod, arg, [...b.path, ...path], depth + 1) : undefined;
          if (!got) return undefined;
          all.push(...got);
        }
        return all;
      }
      if (b?.kind === 'forOf' && !assignmentsOf(b).length) return functionsAt(b.mod, b.stmt.right, ['*', ...b.path, ...path], depth + 1);
      if (b?.kind !== 'var' || !b.declarator.init || assignmentsOf(b).length) return undefined;
      return functionsAt(b.mod, b.declarator.init, [...b.path, ...path], depth + 1);
    }
    if (node.type === 'ArrayExpression' && path.length > 0 && (path[0] === '*' || typeof path[0] === 'number')) {
      const items = path[0] === '*' ? node.elements : [node.elements[path[0] as number]];
      const all: Array<{ mod: Mod; fn: Node }> = [];
      for (const e of items) {
        const got = e && e.type !== 'SpreadElement' ? functionsAt(mod, e, path.slice(1), depth + 1) : undefined;
        if (!got) return undefined;
        all.push(...got);
      }
      return all;
    }
    if (node.type === 'ObjectExpression' && path.length > 0) {
      const [k, ...rest] = path;
      let value: Node | undefined;
      for (const p of node.properties) {
        if (p.type === 'SpreadElement' || p.computed) return undefined;
        if (keyName(p.key) === k) value = p.value;
      }
      return value ? functionsAt(mod, value, rest, depth + 1) : undefined;
    }
    if (node.type === 'CallExpression') {
      const f = functionOf(mod, node.callee);
      if (!f) return undefined;
      const all: Array<{ mod: Mod; fn: Node }> = [];
      for (const r of returnsOf(f.fn)) {
        const got = functionsAt(f.mod, r, path, depth + 1);
        if (!got) return undefined;
        all.push(...got);
      }
      return all;
    }
    return undefined;
  }

  /** The expressions a function returns (its body, for an arrow with no braces). */
  function returnsOf(fn: Node): Node[] {
    if (fn.type === 'ArrowFunctionExpression' && fn.expression) return [fn.body];
    const out: Node[] = [];
    const look = (n: Node) => {
      if (n.type === 'ReturnStatement') { if (n.argument) out.push(n.argument); return; }
      if (FUNCTIONS.has(n.type) || n.type === 'ClassBody') return;
      for (const c of children(n)) look(c);
    };
    for (const c of children(fn.body)) look(c);
    return out;
  }

  /** The helper of test/helpers/scriptEnv.ts a callee names, if it names one. */
  function helperOf(mod: Mod, callee: Node): string | undefined {
    callee = unwrap(callee);
    if (callee.type !== 'Identifier') return undefined;
    const b = follow(lookup(mod, callee, callee.name));
    if (b?.kind !== 'import') return undefined;
    const m = resolveModule(b.mod.file, b.source);
    return m?.file === HELPERS ? b.imported : undefined;
  }

  /** Whether a callee is one of node:path's functions that only joins its parts. */
  function pathFunction(mod: Mod, callee: Node): boolean {
    callee = unwrap(callee);
    const fromPath = (b: Binding | undefined) => b?.kind === 'import' && /^(node:)?path(\/posix)?$/.test(b.source);
    if (callee.type === 'Identifier') {
      const b = lookup(mod, callee, callee.name);
      return fromPath(b) && PATH_FUNCTIONS.has((b as { imported: string }).imported);
    }
    if (callee.type === 'MemberExpression' && !callee.computed && PATH_FUNCTIONS.has(callee.property.name) && callee.object.type === 'Identifier') {
      return fromPath(lookup(mod, callee.object, callee.object.name));
    }
    return false;
  }

  /** Whether the object `node` makes surely has field `k` of its own (so a spread of it puts its own there). */
  function hasField(mod: Mod, node: Node, k: Key, depth = 0): boolean {
    node = unwrap(node);
    if (!node || depth > 16) return false;
    if (node.type === 'ObjectExpression') {
      return node.properties.some((p: Node) => p.type === 'SpreadElement' ? hasField(mod, p.argument, k, depth + 1) : !p.computed && keyName(p.key) === k);
    }
    if (node.type === 'CallExpression') {
      const helper = helperOf(mod, node.callee);
      if (helper !== undefined) return GIVES_PATH[helper]?.[0] === k;
      const f = functionOf(mod, node.callee);
      const returns = f ? returnsOf(f.fn) : [];
      return returns.length > 0 && returns.every((r) => hasField(f!.mod, r, k, depth + 1));
    }
    if (node.type === 'Identifier') {
      const b = follow(lookup(mod, node, node.name));
      return b?.kind === 'var' && b.path.length === 0 && !!b.declarator.init && assignmentsOf(b).length === 0 && hasField(b.mod, b.declarator.init, k, depth + 1);
    }
    return false;
  }

  const memo = new Map<string, boolean>();
  /** Whether the value at `path` (fields and indices) within `node`'s value holds no folder but the helpers'. */
  function safe(mod: Mod, node: Node, path: Key[] = []): boolean {
    if (!node) return true;
    const key = `${mod.file}:${node.start}:${node.end}:${node.type}:${path.join('.')}`;
    const known = memo.get(key);
    if (known !== undefined) return known;
    memo.set(key, true); // a value that comes back to itself adds nothing new
    const result = judge(mod, node, path);
    memo.set(key, result);
    return result;
  }

  function sourcesSafe(b: Binding | undefined, path: Key[]): boolean {
    if (!b) return false;
    switch (b.kind) {
      case 'var': {
        if (!fieldWritesSafe(b, path)) return false;
        if (!b.declarator.init && b.defaults.length === 0 && assignmentsOf(b).length === 0) return true;
        return (b.declarator.init ? safe(b.mod, b.declarator.init, [...b.path, ...path]) : true)
          && b.defaults.every((d) => safe(b.mod, d, path))
          && assignmentsOf(b).every((a) => safe(a.mod, a.node, [...a.path, ...path]));
      }
      case 'forOf': return safe(b.mod, b.stmt.right, ['*', ...b.path, ...path]) && assignmentsOf(b).every((a) => safe(a.mod, a.node, [...a.path, ...path]));
      case 'param': {
        if (!fieldWritesSafe(b, path)) return false;
        if (!b.defaults.every((d) => safe(b.mod, d, path))) return false;
        if (assignmentsOf(b).some((a) => !safe(a.mod, a.node, [...a.path, ...path]))) return false;
        const rows = eachRows(b.mod, b.fn);
        if (rows) return rows.every((row) => {
          // A test of a table (`it.each([[…], …])(name, (a, b) => …)`): each row's item, or the row when it is no list.
          const item = row.type === 'ArrayExpression' ? row.elements[b.index] : b.index === 0 ? row : undefined;
          return item === undefined || item === null ? true : item.type !== 'SpreadElement' && safe(b.mod, item, [...b.path, ...path]);
        });
        const calls = callsOf(b.mod, b.fn);
        if (!calls) return inLauncherMock(b.mod, b.fn);
        return calls.every((c) => {
          const arg = c.call.arguments[b.index];
          if (c.call.arguments.slice(0, b.index + 1).some((a: Node) => a.type === 'SpreadElement')) return false;
          return arg === undefined ? true : safe(c.mod, arg, [...b.path, ...path]);
        });
      }
      case 'import': {
        const m = resolveModule(b.mod.file, b.source);
        if (!m || m.file === HELPERS) return false;
        return sourcesSafe(exported(m, b.imported), path);
      }
      default: return false;
    }
  }

  /** The rows of the table when `fn` is the test of `it.each(table)` (`test`, `describe` too), written as a list in this file. */
  function eachRows(mod: Mod, fn: Node): Node[] | undefined {
    const p = mod.parent.get(fn);
    if (p?.type !== 'CallExpression' || p.arguments[1] !== fn) return undefined;
    const callee = unwrap(p.callee);
    if (callee.type !== 'CallExpression') return undefined;
    const each = unwrap(callee.callee);
    if (each.type !== 'MemberExpression' || each.computed || each.property.name !== 'each') return undefined;
    let base = unwrap(each.object);
    while (base.type === 'MemberExpression' && !base.computed) base = unwrap(base.object);
    if (base.type !== 'Identifier' || !['it', 'test', 'describe'].includes(base.name)) return undefined;
    const table = unwrap(callee.arguments[0]);
    if (table?.type !== 'ArrayExpression' || table.elements.some((e: Node | null) => !e || e.type === 'SpreadElement')) return undefined;
    return table.elements.map((e: Node) => unwrap(e));
  }

  /**
   * Every value written into a field of binding `b`'s value, anywhere it is
   * named (`w.bin = …`, `w['env'].PATH = …`, `Object.assign(w, …)`), with
   * the fields written (undefined: a computed one, which may be any).
   */
  const writesCache = new Map<Node, Array<{ mod: Mod; node: Node; keys: Array<Key | undefined> }>>();
  function fieldWrites(b: Binding): Array<{ mod: Mod; node: Node; keys: Array<Key | undefined> }> {
    const cached = writesCache.get(b.id);
    if (cached) return cached;
    const out: Array<{ mod: Mod; node: Node; keys: Array<Key | undefined> }> = [];
    if (b.id.type === 'Identifier') {
      for (const use of usesOf(b)) {
        let n: Node = use.node;
        let p: Node = use.mod.parent.get(n);
        const keys: Array<Key | undefined> = [];
        while (p && (WRAPPERS.has(p.type) || (p.type === 'MemberExpression' && p.object === n))) {
          if (p.type === 'MemberExpression') keys.push(p.computed ? (p.property.type === 'Literal' ? p.property.value : undefined) : p.property.name);
          n = p; p = use.mod.parent.get(n);
        }
        if (keys.length && p?.type === 'AssignmentExpression' && p.left === n) out.push({ mod: use.mod, node: p.right, keys });
        const callee = p?.type === 'CallExpression' ? unwrap(p.callee) : undefined;
        if (callee?.type === 'MemberExpression' && !callee.computed && callee.property.name === 'assign' && unwrap(callee.object).type === 'Identifier'
          && unwrap(callee.object).name === 'Object' && p.arguments[0] === n) {
          for (const a of p.arguments.slice(1)) out.push({ mod: use.mod, node: a.type === 'SpreadElement' ? a.argument : a, keys });
        }
      }
    }
    writesCache.set(b.id, out);
    return out;
  }
  /** Whether each write into binding `b`'s fields that reaches the value at `path` puts there what is safe. */
  function fieldWritesSafe(b: Binding, path: Key[]): boolean {
    // A write names fields of the variable's value; the value asked for is `path` within it.
    return fieldWrites(b).every((w) => {
      if (w.keys.length > path.length) return true; // inside a PATH value, a string: the `.PATH =` sink has it
      if (!w.keys.every((k, i) => k === undefined || k === path[i])) return true;
      return safe(w.mod, w.node, path.slice(w.keys.length));
    });
  }

  /** Every value assigned to binding `b` after its declaration, with the path to it in what was assigned. */
  function assignmentsOf(b: Binding): Array<{ mod: Mod; node: Node; path: Key[] }> {
    const out: Array<{ mod: Mod; node: Node; path: Key[] }> = [];
    walk(b.mod.program, (n) => {
      if (n.type !== 'AssignmentExpression') return;
      const name = (b.id.type === 'Identifier' ? b.id.name : undefined) ?? identifierIn(b);
      if (!name) return;
      const at = bindsAt(n.left.type === 'Identifier' ? n.left : n.left, name);
      if (!at) return;
      const target = findIdentifier(n.left, name);
      if (target && sameBinding(lookup(b.mod, target, name), b)) out.push({ mod: b.mod, node: n.right, path: at.path });
    });
    return out;
  }
  function identifierIn(b: Binding): string | undefined {
    let name: string | undefined;
    walk(b.id, (n) => { if (!name && n.type === 'Identifier') name = n.name; });
    return name;
  }
  function findIdentifier(pattern: Node, name: string): Node | undefined {
    let found: Node | undefined;
    walk(pattern, (n) => { if (!found && n.type === 'Identifier' && n.name === name) found = n; });
    return found;
  }

  /** Every call of function `fn` in the files, or undefined when it is also used another way (passed on, a method, a callback). */
  function callsOf(mod: Mod, fn: Node): Array<{ mod: Mod; call: Node }> | undefined {
    let b: Binding | undefined;
    if (fn.type === 'FunctionDeclaration' && fn.id) b = { kind: 'fn', mod, fn, id: fn.id };
    else {
      const p = mod.parent.get(fn);
      const d = p?.type === 'VariableDeclarator' && p.init === fn ? p : (WRAPPERS.has(p?.type) && mod.parent.get(p)?.type === 'VariableDeclarator' ? mod.parent.get(p) : undefined);
      if (d?.id.type === 'Identifier') b = lookup(mod, d.id, d.id.name) ?? undefined;
      if (b && !(b.kind === 'var' && b.declarator === d)) b = undefined;
      // A method written in an object (`{ run: (extra) => … }`): its calls, wherever the object went.
      if (!b && p?.type === 'Property' && p.value === fn && !p.computed && mod.parent.get(p)?.type === 'ObjectExpression') return opaque(mod) ? undefined : holderCalls(mod, mod.parent.get(p), [keyName(p.key)!]);
    }
    if (!b || opaque(mod)) return undefined;
    const calls: Array<{ mod: Mod; call: Node }> = [];
    for (const use of usesOf(b)) {
      const p = use.mod.parent.get(use.node);
      if (p?.type === 'CallExpression' && p.callee === use.node) calls.push({ mod: use.mod, call: p });
      else if (typeOnly(use.mod, use.node)) continue;
      else if (p?.type === 'Property' && (p.value === use.node || (p.shorthand && p.key === use.node)) && !p.computed && use.mod.parent.get(p)?.type === 'ObjectExpression') {
        // A method of an object (a world's run): its calls, wherever the object went.
        const more = holderCalls(use.mod, use.mod.parent.get(p), [keyName(p.key)!]);
        if (!more) return undefined;
        calls.push(...more);
      } else return undefined;
    }
    return calls;
  }
  /** Whether an identifier is only in a type (`ReturnType<typeof run>`): no use of the value. */
  function typeOnly(mod: Mod, node: Node): boolean {
    for (let p = mod.parent.get(node); p; p = mod.parent.get(p)) {
      if (p.type === 'TSTypeQuery' || p.type === 'TSTypeReference' || p.type === 'TSTypeAnnotation') return true;
      if (!p.type.startsWith('TS') && p.type !== 'MemberExpression') return false;
    }
    return false;
  }
  /**
   * Every call of the method at `keys` (fields, then the method's name) in
   * the object `expr` makes: followed where the object goes (a variable, a
   * function's return and its calls, an argument and the parameter it
   * becomes, a field of another object, a spread into one, `await`), to
   * `x.k(…)` and a name destructured from it. Undefined when it goes where
   * the files do not say, or the method is taken without a call.
   */
  function holderCalls(mod: Mod, expr: Node, keys: string[], depth = 0): Array<{ mod: Mod; call: Node }> | undefined {
    if (depth > 16) return undefined;
    let n = expr;
    let p = mod.parent.get(n);
    while (p && WRAPPERS.has(p.type)) { n = p; p = mod.parent.get(n); }
    if (!p) return undefined;
    const [k, ...rest] = keys as [string, ...string[]];
    const all = (lists: Array<Array<{ mod: Mod; call: Node }> | undefined>) => lists.some((l) => !l) ? undefined : lists.flat() as Array<{ mod: Mod; call: Node }>;
    const named = (b: Binding | undefined, more: string[]) => {
      if (!b) return undefined;
      const lists: Array<Array<{ mod: Mod; call: Node }> | undefined> = [];
      for (const u of usesOf(b)) {
        if (typeOnly(u.mod, u.node)) continue;
        if (more.length === 0) {
          const up = u.mod.parent.get(u.node);
          lists.push(up?.type === 'CallExpression' && up.callee === u.node ? [{ mod: u.mod, call: up }] : undefined);
        } else lists.push(holderCalls(u.mod, u.node, more, depth + 1));
      }
      return all(lists);
    };
    const pattern = (pat: Node, at: Mod) => {
      if (pat.type === 'Identifier') return named(lookup(at, pat, pat.name), keys);
      if (pat.type !== 'ObjectPattern') return undefined;
      const lists: Array<Array<{ mod: Mod; call: Node }> | undefined> = [];
      for (const prop of pat.properties) {
        if (prop.type === 'RestElement' || prop.computed) return undefined;
        if (keyName(prop.key) !== k) continue;
        const v = prop.value.type === 'AssignmentPattern' ? prop.value.left : prop.value;
        if (v.type !== 'Identifier') return undefined;
        lists.push(named(lookup(at, v, v.name), rest));
      }
      return all(lists);
    };
    if (p.type === 'MemberExpression' && p.object === n) {
      const name = p.computed ? (p.property.type === 'Literal' ? p.property.value : undefined) : p.property.name;
      if (name !== k) return name === undefined ? undefined : [];
      if (rest.length) return holderCalls(mod, p, rest, depth + 1);
      const up = mod.parent.get(p);
      return up?.type === 'CallExpression' && up.callee === p ? [{ mod, call: up }] : undefined;
    }
    if (p.type === 'SpreadElement' && mod.parent.get(p)?.type === 'ObjectExpression') return holderCalls(mod, mod.parent.get(p), keys, depth + 1);
    if (p.type === 'Property' && (p.value === n || (p.shorthand && p.key === n)) && !p.computed && mod.parent.get(p)?.type === 'ObjectExpression') {
      return holderCalls(mod, mod.parent.get(p), [keyName(p.key)!, ...keys], depth + 1);
    }
    if (p.type === 'ReturnStatement' || (FUNCTIONS.has(p.type) && p.body === n)) {
      let fn = p;
      while (fn && !FUNCTIONS.has(fn.type)) fn = mod.parent.get(fn);
      const calls = fn ? callsOf(mod, fn) : undefined;
      return calls ? all(calls.map((c) => holderCalls(c.mod, c.call, keys, depth + 1))) : undefined;
    }
    if (p.type === 'CallExpression' && p.arguments.includes(n)) {
      // Each function it may be (one of a list of them, too), and the parameter it becomes in each.
      const at = p.arguments.indexOf(n);
      const fns = functionsAt(mod, p.callee, []);
      if (!fns || p.arguments.slice(0, at).some((a: Node) => a.type === 'SpreadElement')) return undefined;
      return all(fns.map((f) => {
        const param = f.fn.params[at];
        return param ? pattern(param.type === 'AssignmentPattern' ? param.left : param, f.mod) : [];
      }));
    }
    if (p.type === 'VariableDeclarator' && p.init === n) return pattern(p.id, mod);
    return undefined;
  }

  function judge(mod: Mod, node: Node, path: Key[]): boolean {
    switch (node.type) {
      case 'Literal': return true;
      // A function has no fields: nothing at a path in it (a method of that name called elsewhere with a callback).
      case 'ArrowFunctionExpression': case 'FunctionExpression': return path.length > 0;
      case 'TemplateLiteral': return path.length > 0 || node.expressions.every((e: Node) => safe(mod, e));
      case 'Identifier': {
        if (node.name === 'undefined') return true;
        return sourcesSafe(lookup(mod, node, node.name), path);
      }
      case 'MemberExpression': {
        const k = node.computed ? (node.property.type === 'Literal' ? node.property.value : undefined) : node.property.name;
        if (k === undefined) return false;
        const obj = unwrap(node.object);
        if (obj.type === 'Identifier' && obj.name === 'process' && !lookup(mod, obj, 'process')) return k === 'execPath' || path.length > 0;
        if (obj.type === 'MemberExpression' && !obj.computed && obj.property.name === 'env' && unwrap(obj.object).type === 'Identifier'
          && unwrap(obj.object).name === 'process' && !lookup(mod, unwrap(obj.object), 'process')) return k === 'PATH';
        return safe(mod, node.object, [k, ...path]);
      }
      case 'CallExpression': {
        const helper = helperOf(mod, node.callee);
        if (helper !== undefined) {
          if (MAKES_ENTRY.has(helper)) return true;
          if (NO_PATH.has(helper)) return path.length === 1 && path[0] === 'PATH';
          // Quoted for a shell's source: the folder it was.
          if (helper === 'shellWord') return node.arguments.every((a: Node) => safe(mod, a));
          const field = GIVES_PATH[helper];
          return !!field && field.length === path.length && field.every((f, i) => f === path[i]);
        }
        if (pathFunction(mod, node.callee)) return path.length > 0 || node.arguments.every((a: Node) => safe(mod, a));
        const callee = unwrap(node.callee);
        if (callee.type === 'Identifier' && callee.name === 'String' && !lookup(mod, callee, 'String')) return node.arguments.every((a: Node) => safe(mod, a));
        if (callee.type === 'MemberExpression' && !callee.computed && TEXT_METHODS.has(callee.property.name)) {
          return safe(mod, callee.object) && node.arguments.every((a: Node) => FUNCTIONS.has(unwrap(a).type) || unwrap(a).type === 'Identifier' && a.name === 'Boolean' || safe(mod, a));
        }
        // A matcher (expect.stringContaining(…)) makes no folder.
        if (callee.type === 'MemberExpression' && unwrap(callee.object).type === 'Identifier' && unwrap(callee.object).name === 'expect') return node.arguments.every((a: Node) => safe(mod, a));
        const f = functionOf(mod, node.callee);
        if (f) return returnsOf(f.fn).every((r) => safe(f.mod, r, path));
        // A method of an object the files make (a world's env()).
        if (callee.type === 'MemberExpression' && !callee.computed) {
          const fns = functionsAt(mod, callee.object, [callee.property.name]);
          return !!fns && fns.length > 0 && fns.every((g) => returnsOf(g.fn).every((r) => safe(g.mod, r, path)));
        }
        return false;
      }
      case 'BinaryExpression': return node.operator !== '+' || path.length > 0 || (safe(mod, node.left) && safe(mod, node.right));
      case 'LogicalExpression': return safe(mod, node.left, path) && safe(mod, node.right, path);
      case 'ConditionalExpression': return safe(mod, node.consequent, path) && safe(mod, node.alternate, path);
      case 'AssignmentExpression': return safe(mod, node.right, path);
      case 'SequenceExpression': return safe(mod, node.expressions.at(-1), path);
      case 'ObjectExpression': {
        if (path.length === 0) return false;
        const [k, ...rest] = path;
        // What may give field `k` its value: the last that surely does (a field of that name, or a spread of an object that has it), and each spread after it.
        let found: Node | undefined; const spreadsAfter: Node[] = [];
        for (const p of node.properties) {
          if (p.type === 'SpreadElement') {
            if (k !== '*' && hasField(mod, p.argument, k!)) { found = undefined; spreadsAfter.length = 0; }
            spreadsAfter.push(p.argument);
            continue;
          }
          // A field whose name is worked out: it may be `k`, so its value is judged as k's would be.
          if (p.computed && p.kind === 'init' && !p.method) { if (!safe(mod, p.value, rest)) return false; continue; }
          if (p.computed || p.kind !== 'init' || p.method) { if (k === '*' || keyName(p.key) === k) return false; continue; }
          if (keyName(p.key) === k || k === '*') { found = p.value; spreadsAfter.length = 0; }
        }
        return (found ? safe(mod, found, rest) : true) && spreadsAfter.every((s) => safe(mod, s, path));
      }
      case 'ArrayExpression': {
        if (path.length > 0 && typeof path[0] !== 'number' && path[0] !== '*') return true;
        const rest = path.slice(1);
        const i = path[0];
        if (typeof i === 'number' && !node.elements.slice(0, i + 1).some((e: Node | null) => e?.type === 'SpreadElement')) {
          return !node.elements[i] || safe(mod, node.elements[i], rest);
        }
        return node.elements.every((e: Node) => !e || (e.type === 'SpreadElement' ? safe(mod, e.argument, path) : safe(mod, e, path.length ? rest : [])));
      }
      default:
        if (WRAPPERS.has(node.type)) return safe(mod, node.expression ?? node.argument, path);
        return false;
    }
  }

  /** Whether a callee is one of node:child_process's that start a process: by its name, or by the module it was imported from. */
  function launcher(mod: Mod, callee: Node): boolean {
    callee = unwrap(callee);
    const fromChildProcess = (b: Binding | undefined) => b?.kind === 'import' && /^(node:)?child_process$/.test(b.source);
    if (callee.type === 'Identifier') {
      const b = lookup(mod, callee, callee.name);
      return fromChildProcess(b) && LAUNCHERS.has((b as { imported: string }).imported);
    }
    if (callee.type !== 'MemberExpression' || callee.computed || !LAUNCHERS.has(callee.property.name)) return false;
    // `spawn` and the rest on any object (a mock's real module too); `exec` only on child_process's.
    if (callee.property.name !== 'exec') return true;
    const obj = unwrap(callee.object);
    return obj.type === 'Identifier' && fromChildProcess(lookup(mod, obj, obj.name));
  }

  /**
   * What of a launch's arguments must give a PATH a fixture made, and at
   * which path: its options (spawn, spawnSync, execFile, execFileSync and
   * fork take (command, args?, options?); exec and execSync (command,
   * options?)) at env.PATH; when a spread hides which argument they are,
   * every argument but the command, and each item of a spread list.
   */
  function launchChecks(mod: Mod, call: Node): Array<{ node: Node; path: Key[] }> {
    const args: Node[] = call.arguments;
    const callee = unwrap(call.callee);
    const name = callee.type === 'Identifier' ? (lookup(mod, callee, callee.name) as { imported?: string } | undefined)?.imported : callee.property.name;
    const at = args.findIndex((a) => a.type === 'SpreadElement');
    const index = name === 'exec' || name === 'execSync' ? 1 : args.length >= 3 || (args[1] && arrayish(mod, args[1])) ? 2 : 1;
    if (at !== -1 && at <= index) {
      return args.flatMap((a, i) => a.type === 'SpreadElement' ? [{ node: a.argument, path: ['*', 'env', 'PATH'] }]
        : i === 0 || FUNCTIONS.has(unwrap(a).type) || arrayish(mod, a) ? [] : [{ node: a, path: ['env', 'PATH'] }]);
    }
    const opts = args[index];
    if (!opts || FUNCTIONS.has(unwrap(opts).type)) return [];
    return [{ node: opts, path: ['env', 'PATH'] }];
  }
  /**
   * Whether `fn` is written in a mock of node:child_process (`vi.mock('node:child_process', …)`):
   * what its parameters are given is the code under test's own launch, not a fixture's.
   */
  function inLauncherMock(mod: Mod, fn: Node): boolean {
    for (let n = fn, p = mod.parent.get(n); p; n = p, p = mod.parent.get(p)) {
      if (p.type !== 'CallExpression' || p.arguments[1] !== n) continue;
      const callee = unwrap(p.callee);
      const what = unwrap(p.arguments[0]);
      if (callee.type === 'MemberExpression' && !callee.computed && ['mock', 'doMock'].includes(callee.property.name)
        && unwrap(callee.object).type === 'Identifier' && unwrap(callee.object).name === 'vi'
        && what?.type === 'Literal' && /^(node:)?child_process$/.test(String(what.value))) return true;
    }
    return false;
  }
  /** Whether `node` is an array of arguments: written as one, made by an array's method, or a variable or parameter typed as one. */
  function arrayish(mod: Mod, node: Node): boolean {
    node = unwrap(node);
    if (node.type === 'ArrayExpression') return true;
    if (node.type === 'CallExpression') {
      const callee = unwrap(node.callee);
      return callee.type === 'MemberExpression' && !callee.computed && ['slice', 'map', 'filter', 'concat', 'flat', 'flatMap'].includes(callee.property.name);
    }
    if (node.type !== 'Identifier') return false;
    const b = lookup(mod, node, node.name);
    if (!b || (b.kind !== 'var' && b.kind !== 'param')) return false;
    const typed = b.id.typeAnnotation?.typeAnnotation;
    if (typed && (typed.type === 'TSArrayType' || (typed.type === 'TSTypeOperator' && typed.typeAnnotation?.type === 'TSArrayType')
      || (typed.type === 'TSTypeReference' && /^(ReadonlyArray|Array)$/.test(typed.typeName?.name ?? '')))) return true;
    const p = b.mod.parent.get(b.id);
    if (p?.type === 'RestElement') return true;
    return b.kind === 'var' && b.path.length === 0 && !!b.declarator.init && assignmentsOf(b).length === 0 && arrayish(b.mod, b.declarator.init);
  }

  /** Whether `node` is (part of) what an `expect(…)` matcher is given: a text a test expects, not one it runs. */
  function expected(mod: Mod, node: Node): boolean {
    let n = node;
    for (let p = mod.parent.get(n); p; n = p, p = mod.parent.get(n)) {
      if (p.type === 'BinaryExpression' || p.type === 'TemplateLiteral' || WRAPPERS.has(p.type)) continue;
      if (p.type !== 'CallExpression' || !p.arguments.includes(n)) return false;
      let obj = unwrap(p.callee);
      while (obj.type === 'MemberExpression') obj = unwrap(obj.object);
      while (obj.type === 'CallExpression' && unwrap(obj.callee).type === 'MemberExpression') obj = unwrap(unwrap(obj.callee).object);
      return obj.type === 'CallExpression' && unwrap(obj.callee).type === 'Identifier' && unwrap(obj.callee).name === 'expect'
        || obj.type === 'Identifier' && obj.name === 'expect';
    }
    return false;
  }

  /**
   * Every value the files give an environment variable `name`: a field of
   * that name in an object (`{ NAME: … }`), an assignment to one
   * (`env.NAME = …`), `vi.stubEnv('NAME', …)`.
   */
  const variableCache = new Map<string, Array<{ mod: Mod; node: Node }>>();
  function variableValues(name: string): Array<{ mod: Mod; node: Node }> {
    const cached = variableCache.get(name);
    if (cached) return cached;
    const out: Array<{ mod: Mod; node: Node }> = [];
    for (const mod of mods.values()) {
      walk(mod.program, (n, p) => {
        if (n.type === 'Property' && p?.type === 'ObjectExpression' && keyName(n.key) === name && !n.computed) out.push({ mod, node: n.value });
        else if (n.type === 'AssignmentExpression' && n.left.type === 'MemberExpression') {
          const k = n.left.computed ? (n.left.property.type === 'Literal' ? n.left.property.value : undefined) : n.left.property.name;
          if (k === name) out.push({ mod, node: n.right });
        } else if (n.type === 'CallExpression' && n.arguments.length > 1 && n.arguments[0].type === 'Literal' && n.arguments[0].value === name) {
          const callee = unwrap(n.callee);
          if (callee.type === 'MemberExpression' && !callee.computed && callee.property.name === 'stubEnv') out.push({ mod, node: n.arguments[1] });
        }
      });
    }
    variableCache.set(name, out);
    return out;
  }

  // The places a PATH is given, and what each gives.
  const found: string[] = [];
  for (const mod of mods.values()) {
    if (mod.file === HELPERS) continue;
    const lineOf = (at: Node) => mod.src.slice(0, at.start).split('\n').length;
    const report = (value: Node, at: Node = value) => {
      if (safe(mod, value)) return;
      found.push(`${mod.file}:${lineOf(at)}: ${mod.src.slice(value.start, value.end).replace(/\s+/g, ' ')}`);
    };
    const launches: Node[] = [];
    walk(mod.program, (n, p) => {
      if (n.type === 'CallExpression' && launcher(mod, n.callee)) launches.push(n);
      // A shell's text that sets PATH from what it finds when it runs (its own folder, a variable): not a folder the helpers made.
      const texts: Array<{ text: string; at: Node }> = n.type === 'Literal' && typeof n.value === 'string' ? [{ text: n.value, at: n }]
        : n.type === 'TemplateQuasi' || n.type === 'TemplateElement' ? [{ text: n.value.raw.replaceAll('\\$', '$'), at: n }] : [];
      for (const { text, at } of mod.file === SELF ? [] : texts) {
        for (const m of text.matchAll(/(?<![\w$\\])PATH=["']?([^\s"';]*)/g)) {
          // What it adds to the PATH it had: a variable is judged by every value the files give it; anything else a shell works out is refused.
          const rest = m[1]!.replace(/\$\{?PATH\}?/g, '');
          const names = [...rest.matchAll(/\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g)].map((v) => v[1] ?? v[2]!);
          const unproven = rest.replace(/\$(?:\{[A-Za-z_]\w*\}|[A-Za-z_]\w*)/g, '').includes('$')
            || names.some((name) => { const given = variableValues(name); return given.length === 0 || given.some((v) => !safe(v.mod, v.node)); });
          if (unproven && !expected(mod, p?.type === 'TemplateLiteral' ? p : at)) found.push(`${mod.file}:${lineOf(at)}: ${m[0]}`);
        }
      }
      if (n.type === 'Property' && p?.type === 'ObjectExpression' && !n.computed && keyName(n.key) === 'PATH') report(n.value, n);
      else if (n.type === 'AssignmentExpression' && n.left.type === 'MemberExpression') {
        const k = n.left.computed ? (n.left.property.type === 'Literal' ? n.left.property.value : undefined) : n.left.property.name;
        if (k === 'PATH') report(n.right, n);
      } else if (n.type === 'CallExpression') {
        const callee = unwrap(n.callee);
        const name = callee.type === 'MemberExpression' && !callee.computed ? callee.property.name : callee.type === 'Identifier' ? callee.name : undefined;
        if (name === 'stubEnv' && keyName(n.arguments[0]) === 'PATH' && n.arguments[1]) report(n.arguments[1], n);
        const helper = helperOf(mod, n.callee);
        if (helper === 'scriptEnv' && n.arguments[1]) report(n.arguments[1], n);
        if (helper === 'fixtureLauncher' && n.arguments[2]) report(n.arguments[2], n);
      } else if (n.type === 'TemplateLiteral') {
        // PATH=… in a command line or a unit's text: each part put into it before a space or a quote ends it.
        let inPath = false;
        n.quasis.forEach((q: Node, i: number) => {
          const raw: string = q.value.raw;
          inPath = inPath ? /^[^\s"';]*$/.test(raw) : false;
          if (/(?<![\w$\\])PATH=["']?[^\s"';]*$/.test(raw)) inPath = true;
          if (inPath && i < n.expressions.length) report(n.expressions[i], n);
        });
      }
    });
    // Where a process is started: the environment it is given, merged, holds only such a PATH (or none).
    for (const call of launches) {
      const first = lineOf(call), last = mod.src.slice(0, call.end).split('\n').length;
      const prefix = `${mod.file}:`;
      if (found.some((f) => f.startsWith(prefix) && Number(f.slice(prefix.length).split(':')[0]) >= first && Number(f.slice(prefix.length).split(':')[0]) <= last)) continue;
      for (const { node: at, path } of launchChecks(mod, call)) {
        if (!safe(mod, at, path)) found.push(`${mod.file}:${lineOf(at)}: env of ${mod.src.slice(at.start, at.end).replace(/\s+/g, ' ')}`);
      }
    }
  }
  return found;
}

/** Every source file under `dir`, as rawPaths takes them. */
function sources(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const visit = (d: string) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) { if (f !== 'node_modules') visit(p); continue; }
      if (/\.(ts|mts|cts|js|mjs|cjs)$/.test(f) && !f.endsWith('.d.ts')) out[p.split('\\').join('/')] = readFileSync(p, 'utf8');
    }
  };
  visit(dir);
  return out;
}

describe('a test puts on PATH only folders the helpers made (HB-1915)', () => {
  it('none other, in any test file or helper', () => {
    expect(rawPaths(sources('test'))).toEqual([]);
  }, 120_000);

  it('the helpers it trusts are there', () => {
    const helpers = readFileSync(HELPERS, 'utf8');
    for (const name of [...MAKES_ENTRY, ...Object.keys(GIVES_PATH), ...NO_PATH, 'fixtureLauncher']) {
      expect(helpers, name).toMatch(new RegExp(`export function ${name}[<(]`));
    }
    expect(dirname(HELPERS)).toBe('test/helpers');
  });
});

describe('the sweep finds a raw folder however it reaches PATH (HB-1915)', () => {
  // Made-up sources: the helpers module stands in, so its imports resolve; each case is one test file.
  const helpers = { [HELPERS]: 'export function pathEntry(d: string) { return d; }\n' };
  const head = "import { join } from 'node:path';\nimport { fixtureBin, pathEntry, scriptEnv } from './helpers/scriptEnv.js';\n";
  const sweep = (body: string, more: Record<string, string> = {}) => rawPaths({ ...helpers, ...more, 'test/made-up.test.ts': head + body });

  it('a folder joined in the test, given as PATH in each way a test gives one', () => {
    const bin = "const bin = join(dir, 'bin');\n";
    expect(sweep(bin + 'spawnSync(cmd, [], { env: { PATH: bin } });')).toEqual(['test/made-up.test.ts:4: bin']);
    expect(sweep(bin + "spawnSync(cmd, [], { env: { HOME: dir, PATH: '/usr/bin:' + bin } });")).toEqual(["test/made-up.test.ts:4: '/usr/bin:' + bin"]);
    expect(sweep(bin + 'process.env.PATH = bin;')).toEqual(['test/made-up.test.ts:4: bin']);
    expect(sweep(bin + "process.env['PATH'] = bin;")).toEqual(['test/made-up.test.ts:4: bin']);
    expect(sweep(bin + "vi.stubEnv('PATH', bin);")).toEqual(['test/made-up.test.ts:4: bin']);
    expect(sweep(bin + 'scriptEnv(dir, bin);')).toEqual(['test/made-up.test.ts:4: bin']);
    expect(sweep(bin + "spawnSync('sh', ['-c', `PATH=${bin} ./run.sh`]);")).toEqual(['test/made-up.test.ts:4: bin']);
    expect(sweep(bin + 'unit(`Environment="PATH=${bin}:/usr/bin"`);')).toEqual(['test/made-up.test.ts:4: bin']);
  });

  it('through variables, fields, returns, a later assignment and every call of a function', () => {
    expect(sweep("const w = { bin: join(dir, 'bin') };\nconst { bin } = w;\nscriptEnv(dir, bin);")).toEqual(['test/made-up.test.ts:5: bin']);
    expect(sweep("function world() { return { bin: join(dir, 'bin') }; }\nscriptEnv(dir, world().bin);")).toEqual(['test/made-up.test.ts:4: world().bin']);
    expect(sweep("let bin = pathEntry(dir);\nbin = join(dir, 'bin');\nscriptEnv(dir, bin);")).toEqual(['test/made-up.test.ts:5: bin']);
    // A parameter is as good as the worst argument any call passes it.
    const run = 'const run = (folder: string) => scriptEnv(dir, folder);\n';
    expect(sweep(run + "run(pathEntry(a));\nrun(join(dir, 'bin'));")).toEqual(['test/made-up.test.ts:3: folder']);
    expect(sweep(run + 'run(pathEntry(a));\nrun(fixtureBin(b));')).toEqual([]);
    // Handed on, not called: its arguments cannot be known.
    expect(sweep(run + 'run(pathEntry(a));\nlater(run);')).toEqual(['test/made-up.test.ts:3: folder']);
  });

  it('a PATH built in a helper of another file is reported where it is built, and its parameter by what the tests pass', () => {
    const world = { 'test/helpers/world.ts': "import { join } from 'node:path';\nexport function world(root: string) { return { env: { PATH: join(root, 'bin') } }; }\n" };
    expect(sweep("import { world } from './helpers/world.js';\nspawnSync(cmd, [], world(dir));", world)).toEqual(["test/helpers/world.ts:2: join(root, 'bin')"]);
    const runner = { 'test/helpers/runner.ts': 'export function runner(folder: string) { return { env: { PATH: folder } }; }\n' };
    const calls = (arg: string) => sweep("import { runner as r } from './helpers/runner.js';\nspawnSync(cmd, [], r(" + arg + '));', runner);
    expect(calls("join(dir, 'bin')")).toEqual(['test/helpers/runner.ts:1: folder']);
    expect(calls('pathEntry(dir)')).toEqual([]);
    // A helper re-exported from another file is still that helper.
    const again = { ...world, 'test/helpers/index.ts': "export { world as made } from './world.js';\n" };
    expect(sweep("import { made } from './helpers/index.js';\nspawnSync(cmd, [], made(dir));", again)).toEqual(["test/helpers/world.ts:2: join(root, 'bin')"]);
  });

  it('a function of the same name that is not the trusted one is not trusted', () => {
    const own = "import { join } from 'node:path';\nimport { scriptEnv } from './helpers/scriptEnv.js';\nfunction pathEntry(d: string) { return d; }\nscriptEnv(dir, pathEntry(join(dir, 'bin')));";
    expect(rawPaths({ ...helpers, 'test/made-up.test.ts': own })).toEqual(["test/made-up.test.ts:4: pathEntry(join(dir, 'bin'))"]);
    // Nor one whose module is not the helpers'.
    const other = { 'test/helpers/other.ts': 'export function pathEntry(d: string) { return d; }\n' };
    const imported = own.replace("function pathEntry(d: string) { return d; }", "import { pathEntry } from './helpers/other.js';");
    expect(rawPaths({ ...helpers, ...other, 'test/made-up.test.ts': imported })).toEqual(["test/made-up.test.ts:4: pathEntry(join(dir, 'bin'))"]);
  });

  it('a helper whose module is imported whole, or by import(), may be called with anything', () => {
    const runner = { 'test/helpers/runner.ts': 'export function runner(folder: string) { return { env: { PATH: folder } }; }\n' };
    expect(sweep("import * as h from './helpers/runner.js';\nh.runner(join(dir, 'bin'));", runner)).toEqual(['test/helpers/runner.ts:1: folder']);
    expect(sweep("const { runner } = await import('./helpers/runner.js');\nrunner(join(dir, 'bin'));", runner)).toEqual(['test/helpers/runner.ts:1: folder']);
  });

  it('the environment a process is started with, merged from all that is spread into it (review, 9)', () => {
    // Line 3 of each case: where node:child_process's calls come from.
    const launch = (body: string) => sweep("import { execFileSync, execSync, spawn, spawnSync } from 'node:child_process';\n" + body);
    // A helper's object whose PATH is a raw folder, spread over a fixture's environment where the process starts.
    const fromEntries = "function extra() { return Object.fromEntries([['PATH', join(dir, 'bin')]]); }\n";
    expect(launch(fromEntries + 'spawnSync(cmd, [], { env: { ...scriptEnv(dir, pathEntry(a)), ...extra() } });'))
      .toEqual(['test/made-up.test.ts:5: env of { env: { ...scriptEnv(dir, pathEntry(a)), ...extra() } }']);
    // Not started: the same object is no environment of a process.
    expect(sweep(fromEntries + 'spawnSync(cmd, [], { env: { ...scriptEnv(dir, pathEntry(a)), ...extra() } });')).toEqual([]);
    // A world whose bin is set by a helper, then a raw folder written to that field, and returned for PATH.
    const world = 'function makeWorld() { return { bin: fixtureBin(dir) }; }\nconst w = makeWorld();\n'
      + "w.bin = join(dir, 'raw');\nconst pathOf = () => w.bin;\n";
    expect(launch(world + 'spawnSync(cmd, [], { env: { PATH: pathOf() } });')).toEqual(['test/made-up.test.ts:8: pathOf()']);
    expect(launch(world + "execFileSync(cmd, ['x'], { env: { ...scriptEnv(dir, pathEntry(a)), PATH: w.bin } });")).toEqual(['test/made-up.test.ts:8: w.bin']);
    expect(launch("const w = { bin: fixtureBin(dir) };\nObject.assign(w, { bin: join(dir, 'raw') });\nspawnSync(cmd, [], { env: scriptEnv(dir, w.bin) });"))
      .toEqual(['test/made-up.test.ts:6: w.bin']);
    // Variables from elsewhere over the fixture's PATH, unless refused when they name it.
    expect(launch('spawnSync(cmd, [], { env: { ...scriptEnv(dir, pathEntry(a)), ...vars } });')).toEqual(['test/made-up.test.ts:4: env of { env: { ...scriptEnv(dir, pathEntry(a)), ...vars } }']);
    expect(launch("import { pathFree } from './helpers/scriptEnv.js';\nspawnSync(cmd, [], { env: { ...scriptEnv(dir, pathEntry(a)), ...pathFree(vars) } });")).toEqual([]);
    // A spread hides which argument is the options: each is judged.
    expect(launch('const args = (): unknown[] => [cmd, opts];\nspawn(...args());')).toEqual(['test/made-up.test.ts:5: env of args()']);
    expect(launch("const args = (): unknown[] => ['tool', ['x'], { cwd: dir }];\nspawn(...args());")).toEqual([]);
    // The fixture's PATH last wins; what is spread before it does not matter; none given is the PATH the test had.
    expect(launch('spawnSync(cmd, [], { env: { ...process.env, ...scriptEnv(dir, pathEntry(a)) } });')).toEqual([]);
    expect(launch("spawnSync(cmd, ['x'], { cwd: dir });\nexecSync('true');")).toEqual([]);
  });

  it('a shell\'s text that sets PATH from what it finds when it runs, or a variable given a raw folder', () => {
    expect(sweep("writeFileSync(shim, '#!/bin/sh\\nexport HOME=x PATH=\"${0%/*}/bin\"\\nexit 0\\n');")).toEqual(['test/made-up.test.ts:3: PATH="${0%/*}/bin']);
    expect(sweep("writeFileSync(shim, 'PATH=$(dirname \"$0\")/bin exec tool');")).toEqual(['test/made-up.test.ts:3: PATH=$(dirname']);
    expect(sweep("writeFileSync(shim, 'PATH=\"$PATH:/usr/sbin\" exec tool');")).toEqual([]);
    // A variable: judged by every value the files give it.
    const shim = "writeFileSync(shim, 'PATH=\"$TOOLS\" exec tool');\n";
    expect(sweep(shim + "spawnSync(shim, [], { env: { ...scriptEnv(dir, pathEntry(a)), TOOLS: join(dir, 'tools') } });")).toEqual(['test/made-up.test.ts:3: PATH="$TOOLS']);
    expect(sweep(shim + 'spawnSync(shim, [], { env: { ...scriptEnv(dir, pathEntry(a)), TOOLS: pathEntry(t) } });')).toEqual([]);
    expect(sweep(shim)).toEqual(['test/made-up.test.ts:3: PATH="$TOOLS']);
    // A text a test expects to find is not one it runs.
    expect(sweep("expect(read(shim)).toContain('PATH=\"${0%/*}/bin\"');")).toEqual([]);
  });

  it('what the helpers made, the PATH the test was given, and the system folders', () => {
    expect(sweep("const bin = fixtureBin(dir);\nspawnSync(cmd, [], { env: { PATH: `${bin}:/usr/bin:/bin` } });")).toEqual([]);
    expect(sweep("const bin = join(dir, 'bin');\nprocess.env.PATH = `${pathEntry(bin)}:${process.env.PATH}`;")).toEqual([]);
    expect(sweep("const { bin } = { bin: fixtureBin(dir) };\nvi.stubEnv('PATH', bin);")).toEqual([]);
    expect(sweep("scriptEnv(dir, [pathEntry(a), '/usr/bin', process.env.PATH].join(':'));")).toEqual([]);
  });
});

describe('pathEntry: one PATH entry, in a folder the test made (HB-1915)', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
  /** A folder of the test's own, whose path has no `:`: the parent each case makes its folders in. */
  const parent = () => { const p = mkdtempSync(join(tmpdir(), 'hb-path-entry-')); dirs.push(p); return p; };
  const tool = (bin: string) => writeFileSync(join(bin, 'hb-made-up-tool'), '#!/bin/sh\necho from the fixture\n', { mode: 0o700 });

  it('the tests\' temp folder is absolute and has no colon, whatever TMPDIR the run was given', () => {
    expect(isAbsolute(tmpdir())).toBe(true);
    expect(tmpdir()).not.toContain(':');
  });

  it('a folder whose path has a colon: refused with no cleanup list; with one, a link in a folder of the fixture\'s, gone with its teardown (review, 10)', () => {
    // In a process of its own whose temp folder is a new one, so all it makes there can be seen (the shared one holds too many to list).
    const own = parent();
    const child = `
      const { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } = await import('node:fs');
      const { spawnSync } = await import('node:child_process');
      const { join } = await import('node:path');
      const { fixtureBin, pathEntry } = await import(${JSON.stringify(resolve('test/helpers/scriptEnv.ts'))});
      const temp = () => readdirSync(process.env.TMPDIR).filter((name) => !/^tsx-\\d+$/.test(name)).sort(); // tsx's own cache aside
      const root = mkdtempSync(join(process.env.TMPDIR, 'case-'));
      const bin = join(root, 'hb:bin'); mkdirSync(bin);
      writeFileSync(join(bin, 'hb-made-up-tool'), '#!/bin/sh\\necho from the fixture\\n', { mode: 0o700 });
      mkdirSync(join(root, 'hb:root'));
      const refused = (f) => { try { f(); return ''; } catch (e) { return e.message; } };
      const seen = { entry: refused(() => pathEntry(bin)), bin: refused(() => fixtureBin(join(root, 'hb:root'))), refusedTemp: temp(), inBin: readdirSync(bin) };
      const cleanup = [];
      const entry = pathEntry(bin, cleanup);
      Object.assign(seen, { linked: entry, real: realpathSync(entry) === realpathSync(bin), cleanup: cleanup.map((d) => d.startsWith(process.env.TMPDIR + '/')),
        ran: spawnSync('hb-made-up-tool', [], { env: { PATH: entry }, encoding: 'utf8' }).stdout, during: temp().length });
      for (const d of cleanup) rmSync(d, { recursive: true, force: true });
      Object.assign(seen, { gone: !existsSync(entry), after: temp(), left: readdirSync(bin) });
      console.log(JSON.stringify(seen));`;
    const r = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', child], {
      encoding: 'utf8', timeout: 30_000, env: { HOME: own, TMPDIR: own, PATH: '/usr/bin:/bin', NODE_V8_COVERAGE: '' },
    });
    expect(r.status, r.stderr).toBe(0);
    const seen = JSON.parse(r.stdout);
    // Read as a PATH, the folder is two entries, and neither is the folder: with nowhere to keep a link, refused, and nothing made.
    expect(seen.entry).toMatch(/two entries/);
    expect(seen.bin).toMatch(/two entries/);
    expect(seen.refusedTemp).toEqual([expect.stringMatching(/^case-/)]);
    expect(seen.inBin).toEqual(['hb-made-up-tool']);
    // With the fixture's cleanup list: a link with no colon, in a folder of the temp folder that the list holds, through which the command is found.
    expect(seen.linked).not.toContain(':');
    expect(seen).toMatchObject({ real: true, cleanup: [true], ran: 'from the fixture\n', during: 2 });
    // The fixture's teardown takes the link with it: nothing of it left, at once.
    expect(seen).toMatchObject({ gone: true, after: [expect.stringMatching(/^case-/)], left: ['hb-made-up-tool'] });
  });

  it('a folder the test did not make is refused, and nothing is written there', () => {
    const root = parent();
    const outside = realpathSync('test/fixtures');
    const before = readdirSync(outside);
    expect(() => pathEntry(outside)).toThrow(/Not a folder this test made/);
    // Nor through a link from the test's own folder to it.
    symlinkSync(outside, join(root, 'link'));
    expect(() => pathEntry(join(root, 'link'))).toThrow(/Not a folder this test made/);
    // Nor the temp folder itself, nor a file in it, nor a folder that is not there.
    expect(() => pathEntry(tmpdir())).toThrow(/Not a folder this test made/);
    writeFileSync(join(root, 'file'), '');
    expect(() => pathEntry(join(root, 'file'))).toThrow(/Not a folder this test made/);
    expect(() => pathEntry(join(root, 'missing'))).toThrow(/Not a folder this test made/);
    expect(readdirSync(outside)).toEqual(before);
    expect(() => pathEntry('bin')).toThrow(/absolute/);
  });

  it("a folder the test made is one, whatever uid a test mocks process.getuid to give (CI's runner is not uid 1000)", () => {
    const bin = join(parent(), 'bin'); mkdirSync(bin);
    const real = process.getuid?.();
    for (const mocked of [real === undefined ? 4242 : real + 4242, 0, 1000]) {
      const spy = vi.spyOn(process, 'getuid').mockReturnValue(mocked);
      try { expect(pathEntry(bin)).toBe(bin); } finally { spy.mockRestore(); }
    }
  });

  it('its probe is made only where no file has its name: one already there is kept as it was', () => {
    const bin = join(parent(), 'bin'); mkdirSync(bin);
    const taken = join(bin, `.hb-path-probe-${process.pid}`);
    writeFileSync(taken, 'a file of the test\'s own\n', { mode: 0o600 });
    expect(pathEntry(bin)).toBe(bin);
    expect(readFileSync(taken, 'utf8')).toBe('a file of the test\'s own\n');
    expect(statSync(taken).mode & 0o777).toBe(0o600);
    expect(readdirSync(bin)).toEqual([`.hb-path-probe-${process.pid}`]);
  });

  it('a folder the test made is its own entry: a child given it has that one entry, and finds its commands there', () => {
    const bin = join(parent(), 'bin'); mkdirSync(bin); tool(bin);
    const entry = pathEntry(bin);
    expect(entry).toBe(bin);
    const r = spawnSync('hb-made-up-tool', [], { env: { PATH: entry }, encoding: 'utf8' });
    expect(r.error).toBeUndefined();
    expect(r.stdout).toBe('from the fixture\n');
    const seen = spawnSync('/bin/sh', ['-c', 'printf %s "$PATH"'], { env: { PATH: entry }, encoding: 'utf8' }).stdout;
    expect(seen.split(':')).toEqual([entry]);
    expect(realpathSync(seen)).toBe(realpathSync(bin));
    // Nothing of the check is left behind.
    expect(readdirSync(bin)).toEqual(['hb-made-up-tool']);
    // fixtureBin the same, in a folder of its own.
    const other = fixtureBin(parent());
    expect(readdirSync(other)).toEqual([]);
  });
});

describe('the tests\' own temp folder (HB-1915)', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

  it('under a TMPDIR whose path has a colon, a new folder above it that has none', () => {
    const root = mkdtempSync(join(tmpdir(), 'hb-temp-folder-')); dirs.push(root);
    mkdirSync(join(root, 'a'));
    for (const given of [join(root, 'hb:tmp'), join(root, 'hb:tmp', 'deeper'), join(root, 'a', 'b:c')]) {
      const own = ownTempFolder(given);
      expect(own.made).toBe(true);
      expect(own.folder).not.toContain(':');
      expect(dirname(own.folder)).toBe(given.startsWith(join(root, 'a')) ? join(root, 'a') : root);
      expect(statSync(own.folder).isDirectory()).toBe(true);
      rmSync(own.folder, { recursive: true });
    }
  });

  it('a relative TMPDIR is made absolute, and one with no colon is kept', () => {
    expect(ownTempFolder('hb-relative-tmp')).toEqual({ folder: resolve('hb-relative-tmp'), made: false });
    expect(ownTempFolder(tmpdir())).toEqual({ folder: tmpdir(), made: false });
  });
});

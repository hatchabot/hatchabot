import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Node } from '@oxc-project/types';
import { routeModule, runtimeNode } from './helpers/routeBuilders.js';
import { expect, it } from 'vitest';

// Follow the inputs of each create* call through destructuring, forwarding
// callbacks, area builders and late.fill. A returned bundle keeps its fields
// separate, so receiving a queue method doesn't add an edge to its siblings.
type Value = { refs?: string[]; fields?: Record<string, Value>; portPrefix?: string };
const empty: Value = {};
function refs(v: Value): string[] {
  return [...(v.refs ?? []), ...Object.values(v.fields ?? {}).flatMap(refs)];
}
function field(v: Value, key: string): Value {
  return v.fields?.[key] ?? { refs: v.refs };
}

function measure(entry: string, read: (file: string) => string) {
  const edges = new Map<string, Set<string>>();
  const fills = new Map<string, Value>();
  const services = new Set<string>();
  let builds = 0;
  function build(file: string, name: string, args: Value[]): Value {
    const instance = name + '#' + ++builds;
    const { imports, builder, areaTarget } = routeModule(file, read(file));
    const fn = builder(name);
    const scope = new Map<string, Value>();
    const unbuilt: Value = {};
    function bind(pattern: Node, value: Value) {
      if (pattern.type === 'Identifier') {
        scope.set(pattern.name, value);
        return;
      }
      if (pattern.type !== 'ObjectPattern') throw Error('Unknown binding ' + pattern.type);
      for (const p of pattern.properties) {
        if (p.type !== 'Property' || p.key.type !== 'Identifier') throw Error('Unknown binding in ' + name);
        bind(p.value, value === unbuilt ? unbuilt : field(value, p.key.name));
      }
    }
    function evaluate(node: Node): Value {
      const n = runtimeNode(node);
      if (n.type.startsWith('TS')) return empty;
      switch (n.type) {
        case 'Identifier': {
          const value = scope.get(n.name);
          if (value === unbuilt) throw Error('Unfilled forward reference to ' + n.name);
          return value ?? empty;
        }
        case 'MemberExpression':
          if (n.computed || n.property.type !== 'Identifier') throw Error('Unknown member in ' + name);
          return field(evaluate(n.object), n.property.name);
        case 'ObjectExpression': {
          const fields: Record<string, Value> = {};
          const spread: string[] = [];
          for (const p of n.properties) {
            if (p.type === 'SpreadElement') {
              const v = evaluate(p.argument);
              Object.assign(fields, v.fields);
              spread.push(...v.refs ?? []);
            } else if (p.key.type === 'Identifier') fields[p.key.name] = evaluate(p.value);
            else throw Error('Unknown property in ' + name);
          }
          return { refs: spread, fields };
        }
        case 'CallExpression': {
          const args = n.arguments.map(evaluate);
          const callee = runtimeNode(n.callee);
          if (callee.type === 'Identifier') {
            const area = areaTarget(callee.name);
            if (area) return build(area.file, area.name, args);
            const called = imports.get(callee.name)?.name ?? callee.name;
            if (called === 'latePorts') {
              const names = args[0]?.fields;
              if (!names) throw Error('Unknown late port declarations');
              const portPrefix = instance + '.' + n.start + '.';
              const fields = Object.fromEntries(Object.keys(names).map(key => [key, { refs: [portPrefix + key] }]));
              return { portPrefix, fields: { ports: { fields } } };
            }
            if (/^create[A-Z]/.test(called)) {
              const id = called + '@' + instance + ':' + n.start;
              services.add(id);
              edges.set(id, new Set(args.flatMap(refs)));
              return { refs: [id] };
            }
          }
          if (callee.type === 'MemberExpression' && callee.property.type === 'Identifier' && callee.property.name === 'fill') {
            const prefix = evaluate(callee.object).portPrefix;
            const key = n.arguments[0];
            if (!prefix || key?.type !== 'Literal' || typeof key.value !== 'string') throw Error('Unknown late port');
            if (fills.has(prefix + key.value)) throw Error('Duplicate fill of ' + key.value);
            fills.set(prefix + key.value, args[1]!);
            return args[1]!;
          }
          return { refs: [...refs(evaluate(n.callee)), ...args.flatMap(refs)] };
        }
        case 'ArrowFunctionExpression':
        case 'FunctionExpression': {
          const saved = new Map(scope);
          for (const p of n.params) bind(p, empty);
          const result = n.body ? evaluate(n.body) : empty;
          scope.clear();
          for (const [key, value] of saved) scope.set(key, value);
          return result;
        }
        default: {
          const children = Object.values(n).flatMap(v => Array.isArray(v) ? v : [v])
            .filter((v): v is Node => !!v && typeof v === 'object' && 'type' in v);
          return { refs: children.flatMap(c => refs(evaluate(c))) };
        }
      }
    }
    // Mark future locals so a closure cannot hide an edge by referring to a
    // later declaration directly. All forward edges must pass through a port.
    for (const stmt of fn.body!.body) {
      if (stmt.type === 'VariableDeclaration') for (const d of stmt.declarations) bind(d.id, unbuilt);
    }
    fn.params.forEach((p, i) => bind(p, args[i] ?? empty));
    for (const stmt of fn.body!.body) {
      if (stmt.type === 'VariableDeclaration') {
        for (const d of stmt.declarations) bind(d.id, d.init ? evaluate(d.init) : empty);
      } else if (stmt.type === 'ExpressionStatement') evaluate(stmt.expression);
      else if (stmt.type === 'ReturnStatement') return stmt.argument ? evaluate(stmt.argument) : empty;
      else throw Error('Unknown wiring statement ' + stmt.type);
    }
    return empty;
  }
  build(entry, 'buildRouteServices', []);
  for (const [key, value] of fills) edges.set(key, new Set(refs(value)));
  function reachable(from: string) {
    const seen = new Set<string>();
    function visit(id: string) {
      if (seen.has(id)) return;
      seen.add(id);
      if (!edges.has(id)) throw Error('Unresolved service or port ' + id);
      for (const next of edges.get(id)!) visit(next);
    }
    visit(from);
    return seen;
  }
  const paths = new Map([...services].map(s => [s, reachable(s)]));
  const groups = [...services].map(s => [...paths.get(s)!].filter(t => paths.get(t)?.has(s)));
  const largest = groups.sort((a, b) => b.length - a.length)[0] ?? [];
  return { largest: largest.map(s => s.split('@')[0]!).sort(), ports: [...fills.keys()].map(s => s.split('.').at(-1)!).sort() };
}

it('counts services through area results, aliases, callbacks and late ports', () => {
  const sample = `
    function buildArea(x) {
      const first = createFirst(x);
      const other = createOther();
      return { first, other };
    }
    function buildRouteServices() {
      const late = latePorts({ finish: true });
      const later = late.ports;
      const { first: early, other } = buildArea({ callback: () => later.finish.work() });
      late.fill('finish', createLast(early.method));
      const alone = createAlone(other);
    }`;
  expect(measure('sample', () => sample)).toEqual({ largest: ['createFirst', 'createLast'], ports: ['finish'] });
});

it('rejects a service hidden behind an unnamed forward reference', () => {
  const sample = `function buildRouteServices() {
    const one = createOne(() => later.read());
    const { later } = buildArea(one);
  }`;
  expect(() => measure('sample', () => sample)).toThrow('Unfilled forward reference to later');
});

const wrappers = ['EXPR satisfies Service', 'EXPR as Service', '<Service>EXPR', 'EXPR!'];
it.each(wrappers)('counts a factory and rejects a forward reference inside %s', wrapper => {
  const wrap = (expr: string) => '(' + wrapper.replace('EXPR', expr) + ')';
  const cycle = `function buildRouteServices() {
    const late = latePorts({ read: true });
    const first = createFirst(() => late.ports.read());
    const adapter = ${wrap('createAdapter(first)')};
    late.fill('read', createLast(adapter));
  }`;
  expect(measure('sample', () => cycle).largest).toEqual(['createAdapter', 'createFirst', 'createLast']);
  const forward = `function buildRouteServices() {
    const first = createFirst(() => ${wrap('later')}.read());
    const later = createLast(first);
  }`;
  expect(() => measure('sample', () => forward)).toThrow('Unfilled forward reference to later');
});

it('follows all declared members when a factory receives the whole late ports object', () => {
  const sample = `function buildRouteServices() {
    const late = latePorts({ wake: true, check: true });
    const later = late.ports;
    const adapter = createAdapter(later);
    late.fill('wake', createWake(adapter));
    late.fill('check', createCheck(adapter));
  }`;
  expect(measure('sample', () => sample)).toEqual({
    largest: ['createAdapter', 'createCheck', 'createWake'], ports: ['check', 'wake'],
  });
});

it('counts the cycle and both ports inside an API composition helper regardless of its name', () => {
  const routes = resolve('src/api/routes.ts');
  const source = `import { createChatServices as chat } from './chat/example.js';
    function buildRouteServices() { const services = chat(); }`;
  const helper = `export function createChatServices() { return assembleChat(); }
  function assembleChat() {
    const late = latePorts({ first: true, last: true });
    const first = createFirst(() => late.ports.last());
    const last = createLast(() => late.ports.first());
    late.fill('first', first);
    late.fill('last', last);
    return { first, last };
  }`;
  expect(measure(routes, file => file === routes ? source : helper)).toEqual({
    largest: ['createFirst', 'createLast'], ports: ['first', 'last'],
  });
});

/**
 * The largest group of route services that need each other, and the named
 * ports. 10 and 7 since HB-1654's last part: the management agents' door is a
 * service now (createOpsListener, built with createOpsDoorHandlers), and its
 * handlers ask the Hatchabot agent's peer check, the owner notes' push and
 * the machine settings' search, each of which waits on the rebuild queue
 * (directly, or through the reach or the memory limits), while the queue,
 * the backups and the Hatchabot agent open the door (`opsDoor`). The module
 * setter (setOpsHandlers) hid this cycle; it is now named. Before it, the
 * largest group was 6 (the start effects' services), which is still one.
 */
const MUTUAL_SERVICES = 10;
const LATE_PORTS = 7;

it('bounds mutually dependent route services and their late ports', () => {
  const { largest, ports } = measure(resolve('src/api/routes.ts'), file => readFileSync(file, 'utf8'));
  expect.soft(largest.length, largest.join(', ')).toBeLessThanOrEqual(MUTUAL_SERVICES);
  expect.soft(ports.length, ports.join(', ')).toBeLessThanOrEqual(LATE_PORTS);
});

import { readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';

/**
 * registerRoutes (src/api/routes.ts) builds each service once, in one long
 * function (HB-1619). The compiler refuses a const used before its line, but
 * not one named inside a closure handed to a service built earlier
 * (`inLimitsTurn: (id, fn) => settings.limits.inLimitsTurn(id, fn)` above
 * `const settings`): such a closure is safe only while nothing calls it
 * before that line has run. A call that came sooner would throw "Cannot
 * access 'settings' before initialization" at the start, or, read through a
 * `let`, act on nothing.
 *
 * So this holds every service's factory to one rule: while it runs, it calls
 * none of the functions it was handed. It may keep them, and call them later
 * (a request, a timer, a sweep). Each `create*` that registerRoutes imports is
 * wrapped, before routes.ts is first loaded, so that its deps' functions note
 * a call made while their own factory is still on the stack; then the real
 * registerRoutes runs over the test world. With the rule kept, the order of
 * the builds is free of hidden reads: what one service needs of a later one
 * is reached through a closure or a named port (`latePorts`,
 * src/api/latePorts.ts), never at construction.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const ROUTES = resolve(HERE, '../src/api/routes.ts');

/** Each module registerRoutes imports a `create*` factory from, and the factory names, as a specifier from this file. */
const factoryModules = [...readFileSync(ROUTES, 'utf8').matchAll(/^import \{([^}]*)\} from '(\.{1,2}\/[^']+)';$/gm)]
  .map(([, names, from]) => ({
    names: names!.split(',').map((n) => n.trim()).filter((n) => /^create[A-Z]\w*$/.test(n)),
    spec: `./${relative(HERE, resolve(dirname(ROUTES), from!))}`.replace(/^\.\/\.\.\//, '../'),
  }))
  .filter((m) => m.names.length);

const running = new Map<string, number>();
const early: string[] = [];
const built = new Set<string>();

/** A plain deps object whose function-valued fields note a call made while `factory` runs. */
const watchDeps = (factory: string, deps: unknown): unknown => {
  if (!deps || typeof deps !== 'object' || Object.getPrototypeOf(deps) !== Object.prototype) return deps;
  return new Proxy(deps as Record<string | symbol, unknown>, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (typeof value !== 'function') return value;
      return new Proxy(value, {
        apply(fn, thisArg, args) {
          if ((running.get(factory) ?? 0) > 0) early.push(`${factory} called its dep ${String(key)} while it was being built`);
          return Reflect.apply(fn, thisArg, args);
        },
      });
    },
  });
};

const wrapFactory = (name: string, real: (...args: unknown[]) => unknown) => (...args: unknown[]) => {
  built.add(name);
  running.set(name, (running.get(name) ?? 0) + 1);
  try {
    return real(watchDeps(name, args[0]), ...args.slice(1));
  } finally {
    running.set(name, running.get(name)! - 1);
  }
};

describe('the wiring order of registerRoutes (HB-1619)', () => {
  afterAll(() => { for (const { spec } of factoryModules) vi.doUnmock(spec); });

  it('reads each service factory registerRoutes imports', () => {
    // A rename or a multi-line import would leave a factory unwatched: the count is checked below too.
    expect(factoryModules.length).toBeGreaterThan(30);
    for (const m of factoryModules) expect(m.spec).toMatch(/^\.\.\/src\/.+\.js$/);
  });

  it('no service factory calls one of its function deps while it is being built', async () => {
    for (const { spec, names } of factoryModules) {
      vi.doMock(spec, async (importOriginal) => {
        const real = await importOriginal<Record<string, unknown>>();
        const out: Record<string, unknown> = { ...real };
        for (const n of names) out[n] = wrapFactory(n, real[n] as (...args: unknown[]) => unknown);
        return out;
      });
    }
    const { makeWorld } = await import('./support/world.js');
    const w = await makeWorld();
    try {
      expect(early).toEqual([]);
      // Every factory was watched (and so every module's mock took): none was built behind the wrapper's back.
      expect([...built].sort()).toEqual(factoryModules.flatMap((m) => m.names).sort());
    } finally {
      w.routes?.stop();
    }
  });
});

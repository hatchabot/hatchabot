import { readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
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
 *
 * A dep is watched through every plain object it is reached by
 * (`log.warn`, `capacity.claim`, a service handed in whole), not only its
 * top-level functions; and the rule is held twice: with the production
 * timers off, as every other test runs, and with them on (`sweepsOn`, the
 * sweeps a real start begins as it builds its services), the timers faked so
 * none fires.
 *
 * One service does work as it is built when its sweeps are on: the Google
 * connection vault's first cleanup pass (connectionVault.ts, `pass()`). It
 * is not an ordering hazard: up to its first await it reads only the store
 * and the secret store, made before registerRoutes, and what it calls of its
 * deps (the owner's note, the log) comes after that await, so after
 * registerRoutes has built everything, since registerRoutes awaits nothing
 * once it has begun building (held below). The run with the timers on
 * seeds a cleanup so that pass has work, and sees it finish.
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

const isPlain = (v: unknown): v is Record<string | symbol, unknown> =>
  !!v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype;
/** Each plain object watched for a factory, once, so that one reached twice is the same object. */
const watched = new Map<string, WeakMap<object, unknown>>();

/**
 * A plain deps object whose function-valued fields note a call made while
 * `factory` runs, and whose plain-object fields are watched the same way
 * (`path`: how the dep was reached, for the message).
 */
const watchDeps = (factory: string, deps: unknown, path = ''): unknown => {
  if (!isPlain(deps)) return deps;
  const mine = watched.get(factory) ?? watched.set(factory, new WeakMap()).get(factory)!;
  if (mine.has(deps)) return mine.get(deps);
  const proxy = new Proxy(deps, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      // A frozen field must read as itself (a proxy's rule).
      const own = Object.getOwnPropertyDescriptor(target, key);
      if (own && !own.configurable && own.writable === false) return value;
      const name = `${path}${String(key)}`;
      if (isPlain(value)) return watchDeps(factory, value, `${name}.`);
      if (typeof value !== 'function') return value;
      return new Proxy(value, {
        apply(fn, thisArg, args) {
          if ((running.get(factory) ?? 0) > 0) early.push(`${factory} called its dep ${name} while it was being built`);
          return Reflect.apply(fn, thisArg, args);
        },
      });
    },
  });
  mine.set(deps, proxy);
  return proxy;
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

/**
 * Every service factory wrapped before routes.ts is first loaded, and the world (with the whole of registerRoutes)
 * imported here, as the file loads, under those mocks. That import is most of this file's work: 2.5 s with the
 * machine idle, 18 to 29 s at a load of 70 to 100, past the default 30 s at 100 to 130. Made inside a test it took
 * that test's time and needed a bound of two minutes; as the file loads, like any test file's imports, it takes none,
 * and the tests that build a world build it in a tenth of a second (HB-1631).
 */
for (const { spec, names } of factoryModules) {
  vi.doMock(spec, async (importOriginal) => {
    const real = await importOriginal<Record<string, unknown>>();
    const out: Record<string, unknown> = { ...real };
    for (const n of names) out[n] = wrapFactory(n, real[n] as (...args: unknown[]) => unknown);
    return out;
  });
}
const { makeWorld, restartWorld } = await import('./support/world.js');

describe('the wiring order of registerRoutes (HB-1619)', () => {
  afterAll(() => { for (const { spec } of factoryModules) vi.doUnmock(spec); });

  it('reads each service factory registerRoutes imports', () => {
    // A rename or a multi-line import would leave a factory unwatched: the count is checked below too.
    expect(factoryModules.length).toBeGreaterThan(30);
    for (const m of factoryModules) expect(m.spec).toMatch(/^\.\.\/src\/.+\.js$/);
  });

  it('registerRoutes awaits nothing once it has begun building services', () => {
    // So what a factory leaves running past an await (the vault's first pass)
    // goes on only once every service is built and every named port filled.
    const source = readFileSync(ROUTES, 'utf8');
    const body = source.slice(source.indexOf('export async function registerRoutes('));
    const lines = body.slice(0, body.indexOf('\n}\n')).split('\n');
    const awaits = lines.flatMap((l, i) => (/^ {2}(?:(?:const|let) [^=]+= )?await /.test(l) ? [i] : []));
    const firstBuild = lines.findIndex((l) => /^ {2}const \w+ = (?:late\.fill\('\w+', )?create[A-Z]/.test(l));
    expect(firstBuild).toBeGreaterThan(0);
    expect(awaits.length).toBeGreaterThan(0);
    for (const i of awaits) expect(i, `registerRoutes awaits at its line ${lines[i]!.trim()}`).toBeLessThan(firstBuild);
  });

  it('a dep reached through a plain object is watched too', () => {
    early.length = 0;
    const log = { warn: () => undefined };
    const deps = watchDeps('createExample', { log, nested: { deeper: { call: () => 1 } }, frozen: Object.freeze({ f: () => 2 }) }) as { log: typeof log; nested: { deeper: { call(): number } } };
    running.set('createExample', 1);
    try {
      deps.log.warn();
      expect(deps.nested.deeper.call()).toBe(1);
    } finally { running.delete('createExample'); }
    deps.log.warn();
    expect(early).toEqual(['createExample called its dep log.warn while it was being built', 'createExample called its dep nested.deeper.call while it was being built']);
    expect((deps as unknown as { log: object }).log).toBe((deps as unknown as { log: object }).log);
    early.length = 0;
  });

  it('no service factory calls one of its function deps while it is being built', async () => {
    const w = await makeWorld();
    try {
      expect(early).toEqual([]);
      // Every factory was watched (and so every module's mock took): none was built behind the wrapper's back.
      expect([...built].sort()).toEqual(factoryModules.flatMap((m) => m.names).sort());
    } finally {
      w.routes?.stop();
    }
  });

  it('none does with the production timers on either, and stop() and the app\'s close leave no timer', async () => {
    // Google answers the vault's revoke; Telegram, the world's way.
    const answers = (async (u: string | URL | Request) => {
      const host = new URL(typeof u === 'string' ? u : u instanceof URL ? u.href : u.url).host;
      return new Response(JSON.stringify(host === 'api.telegram.org' ? { ok: true, result: [] } : {}), { status: host === 'oauth2.googleapis.com' || host === 'api.telegram.org' ? 200 : 404, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const w = await makeWorld(undefined, 0, { oauthFetch: answers });
    // A deleted connection's token still to end: the vault's first pass, as it is built, has it to do.
    const ref = 'connection/wiring-order-test';
    await w.secrets.put(ref, 'made-up-refresh');
    w.store.recordConnectionCleanup({ secretRef: ref, kind: 'google', ownerId: w.owner, email: 'meal.planner@example.org', clientId: null });
    w.routes?.stop();
    await w.f.close();
    const env = { VITEST: process.env.VITEST, NODE_ENV: process.env.NODE_ENV };
    early.length = 0;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    let again: Awaited<ReturnType<typeof restartWorld>> | undefined;
    try {
      delete process.env.VITEST;
      process.env.NODE_ENV = 'production';
      try {
        again = await restartWorld({ ...w, routes: undefined, f: Fastify() });
      } finally {
        if (env.VITEST === undefined) delete process.env.VITEST; else process.env.VITEST = env.VITEST;
        if (env.NODE_ENV === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = env.NODE_ENV;
      }
      expect(early).toEqual([]);
      // The sweeps are on: their timers are set, and none has fired.
      expect(vi.getTimerCount()).toBeGreaterThan(5);
      // The vault's first pass, begun as it was built, finishes after registerRoutes has answered.
      for (let i = 0; i < 200 && again.store.connectionCleanup(ref); i++) await new Promise((r) => setImmediate(r));
      expect(again.store.connectionCleanup(ref)).toBeUndefined();
      // Every service's timers end with stop(); the management chat's hourly
      // sweep of its cards ends with the app (its onClose, mgmtChat.ts).
      again.routes!.stop();
      expect(vi.getTimerCount()).toBe(1);
      await again.f.close();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      again?.routes?.stop();
      await again?.f.close().catch(() => undefined);
    }
  });
});

/**
 * Named ports for the real cycles of registerRoutes' wiring (HB-1619).
 *
 * registerRoutes (src/api/routes.ts) builds each service once, leaves first.
 * Some need each other: the agent lifecycle takes the settings' limits turn,
 * and the settings service is told of the lifecycle's queue. One of each
 * pair is built first, and what it needs of the other is reached through a
 * port: an object whose field is filled once, right where the later service
 * is built, and read only when the earlier service calls it (a request, a
 * timer, a sweep; never while it is being built, which
 * test/wiringOrder.test.ts holds every factory to).
 *
 * A port read before it is filled throws, naming it, rather than the bare
 * "Cannot access 'x' before initialization" of a closure over a const not
 * yet set; one filled twice, or not named, throws too; and registerRoutes
 * asks `unfilled()` before it answers, so a port nothing fills fails at the
 * start, not at its first call. What each port is for is said where its
 * type is (`Later` in src/api/routes.ts).
 */
export interface LatePorts<T extends object> {
  /** Each port's value, once filled. */
  readonly ports: Readonly<T>;
  /** Fill a port, once, with the service or function now built; answers it, so a build line can fill as it builds. */
  fill<K extends keyof T & string>(name: K, value: T[K]): T[K];
  /** The ports not filled yet. */
  unfilled(): string[];
}

/** `names` lists every port of `T` (the type refuses a missing or an extra one). */
export function latePorts<T extends object>(names: { readonly [K in keyof T]-?: true }): LatePorts<T> {
  const all = Object.keys(names) as (keyof T & string)[];
  const filled: Partial<T> = {};
  const has = (name: string): boolean => Object.prototype.hasOwnProperty.call(filled, name);
  const ports = {} as T;
  for (const name of all) {
    Object.defineProperty(ports, name, {
      enumerable: true,
      get: () => {
        if (!has(name)) throw new Error(`${name} is used before registerRoutes has built it (a named port, src/api/latePorts.ts: filled where ${name} is built)`);
        return filled[name];
      },
    });
  }
  return {
    ports,
    fill: (name, value) => {
      if (!all.includes(name)) throw new Error(`${name} is not a named port of registerRoutes`);
      if (has(name)) throw new Error(`The named port ${name} was filled twice`);
      filled[name] = value;
      return value;
    },
    unfilled: () => all.filter((n) => !has(n)),
  };
}

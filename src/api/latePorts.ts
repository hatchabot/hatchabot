/**
 * A route builder fills each deferred operation once and checks all its ports
 * before returning. For example, building an agent needs embedder credentials,
 * and moving agents to that embedder can queue a rebuild. The root fills
 * the memory search port when its key-retirement listener is in place.
 *
 * Reading an empty port reports its name. The wiring-order tests exercise
 * construction with timers both enabled and disabled.
 */
export interface LatePorts<T extends object> {
  /** Each port's value, once filled. */
  readonly ports: Readonly<T>;
  /** Fill a port, once, with the service or function now built; answers it, so a build line can fill as it builds. */
  fill<K extends keyof T & string>(name: K, value: T[K]): T[K];
  /** The ports not filled yet. */
  unfilled(): string[];
  assertFilled(): void;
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
  const unfilled = () => all.filter((n) => !has(n));
  return {
    ports,
    fill: (name, value) => {
      if (!all.includes(name)) throw new Error(`${name} is not a named port of registerRoutes`);
      if (has(name)) throw new Error(`The named port ${name} was filled twice`);
      filled[name] = value;
      return value;
    },
    unfilled,
    assertFilled() {
      const missing = unfilled();
      if (missing.length) throw new Error(`registerRoutes left named ports unfilled: ${missing.join(', ')}`);
    },
  };
}

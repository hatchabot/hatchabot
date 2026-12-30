import { currentShutdown } from '../util/appShutdown.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { ENV_PREFIX, LEGACY_ENV_PREFIX } from './legacyEnv.js';

// Values the running app has set since startup. A present key with an
// undefined value masks the inherited setting after an owner clears it.
type Values = Map<string, string | undefined>;
const serviceSettings = new AsyncLocalStorage<Values>();
const liveValues = new Map<string, string | undefined>(); // standalone callers
const overrides = () => serviceSettings.getStore() ?? liveValues;

/** Timers, child work and promise continuations keep the start that owns them. */
export function withServiceSettings<T>(start: () => T): T {
  return serviceSettings.run(new Map(), start);
}

/** Requests and calls from an embedding can arrive from outside the service. */
export function bindLiveSettings<A extends unknown[], T>(fn: (...args: A) => T): (...args: A) => T {
  const values = overrides();
  return (...args) => serviceSettings.run(values, fn, ...args);
}

/** Whether these are the running process's own settings (what it wrote since its start counts), not a test's or a file's. */
export const isLiveEnv = (env: NodeJS.ProcessEnv): boolean => env === process.env;

export function readSetting(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const values = overrides();
  if (isLiveEnv(env) && values.has(name)) return values.get(name);
  return env[name];
}

export function setLiveSetting(name: string, value: string | undefined): void {
  overrides().set(name, value);
}

/** Reset the current settings for a fresh standalone reader. */
export function clearLiveSettings(): void {
  overrides().clear();
}

/** The environment for a child that inherits the service's settings. */
export function serviceEnvironment(): NodeJS.ProcessEnv {
  currentShutdown()?.deadlineSignal.throwIfAborted();
  const env = { ...process.env };
  for (const [name, value] of overrides()) {
    if (value === undefined) {
      delete env[name];
      // A child starting with the old spelling alone would restore this key.
      if (name.startsWith(ENV_PREFIX)) delete env[LEGACY_ENV_PREFIX + name.slice(ENV_PREFIX.length)];
    } else env[name] = value;
  }
  return env;
}

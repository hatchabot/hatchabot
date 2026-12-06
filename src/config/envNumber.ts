/**
 * A number the environment sets, or `dflt` when the variable is unset, empty
 * or not a number. Read when called: the services built at the start read
 * their limits once, as `registerRoutes` read them before HB-1619.
 */
export function envNumber(name: string, dflt: number, env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[name];
  const n = Number(raw);
  return Number.isFinite(n) && raw !== '' && raw !== undefined ? n : dflt;
}

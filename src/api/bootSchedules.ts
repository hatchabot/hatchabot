import { join } from 'node:path';
import { databaseDir } from '../envCompat.js';
import { envSettings } from '../config/envCatalog.js';
import type { EventEmitter } from 'node:events';
import type { AppShutdown } from '../util/appShutdown.js';
import { startReconcileLoop, type Providers, type ReconcileOptions } from '../orchestrator/lifecycle/reconcile.js';
import type { Store } from '../store/store.js';

export function serviceRestart(shutdown: AppShutdown, env: NodeJS.ProcessEnv = process.env,
  exit: (code: number) => void = (code) => process.exit(code)) {
  let requested = false;
  return {
    supervised: () => !!(env.INVOCATION_ID || env.XPC_SERVICE_NAME),
    restartOn: () => !env.VITEST,
    exit: () => {
      if (requested) return;
      requested = true;
      void shutdown.stop().then(() => exit(0), () => exit(1));
    },
  };
}

/** Boot registers its signals first, then starts each schedule when its services are ready. */
export function registerBootSchedules(shutdown: AppShutdown, signals: Pick<EventEmitter, 'on' | 'off'> = process,
  exit: (code: number) => void = (code) => process.exit(code), env: NodeJS.ProcessEnv = process.env) {
  const restart = serviceRestart(shutdown, env, exit);
  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    signals.on(sig, restart.exit);
    // A second signal during the final checkpoint must join the same stop.
    shutdown.last(sig, () => { signals.off(sig, restart.exit); });
  }
  return {
    restart,
    startOneShotSweeps(sweep: () => void) {
      sweep();
      shutdown.timer(setInterval(sweep, 10 * 60_000).unref());
    },
    /** Every HATCHABOT_RECONCILE_MS, read as the loop starts: from the catalogue (`env` read alone when it is not the process's own). */
    startReconcile(store: Store, providers: Providers, log: (event: string, detail: Record<string, unknown>) => void,
      bootReconcile: Promise<unknown>, opts: ReconcileOptions) {
      startReconcileLoop(store, providers, log, envSettings.reconcileMs.read(env), bootReconcile, shutdown, opts);
    },
    startMaintenanceTimers(retryNames: () => void, checkPosture: () => void) {
      shutdown.timer(setInterval(retryNames, Number(env.HATCHABOT_NAME_REPAIR_MS ?? 120_000)).unref());
      shutdown.later(checkPosture, 60_000);
      shutdown.timer(setInterval(checkPosture, Number(env.HATCHABOT_POSTURE_SWEEP_MS ?? 86_400_000)).unref());
    },
  };
}

/** Recover channel reservations before construction, as the token provisioner starts reading them. */
export function loadHeldTokens(channel: { loadHeld?(ids: string[]): void } | undefined, store: Store): void {
  channel?.loadHeld?.(store.listAllActiveAgents().map((agent) => agent.id));
}

/** Start these passes once the services and their routes are ready. */
export function startRouteBackgroundWork(modelChanges: { atStart(): void }, memorySearch: { startTimers(): void }): void {
  modelChanges.atStart();
  if (!process.env.VITEST && process.env.NODE_ENV !== 'test') memorySearch.startTimers();
}

/** The recurring jobs enabled for this process. Some jobs only skip Vitest,
 * while the rebuild and pairing sweeps also skip other test environments. */
export function serviceIntervals(env: NodeJS.ProcessEnv = process.env) {
  const sweepsOn = !env.VITEST && env.NODE_ENV !== 'test';
  const checkEveryMs = Number(env.HATCHABOT_SEARCH_CHECK_MS);
  return {
    sweepsOn,
    rebuild: sweepsOn ? Number(env.HATCHABOT_REBUILD_SWEEP_MS) || 5 * 60_000 : 0,
    nameRetry: sweepsOn ? 10 * 60_000 : 0,
    knockCache: env.VITEST ? 0 : Number(env.HATCHABOT_KNOCK_CACHE_MS ?? 30_000),
    pairing: sweepsOn ? Number(env.HATCHABOT_PAIRING_SWEEP_MS ?? 5 * 60_000) : 0,
    restoreDrill: sweepsOn ? 15 * 60_000 : 0,
    browsers: sweepsOn ? Number(env.HATCHABOT_BROWSER_SWEEP_MS) || 60_000 : 0,
    usageSample: env.VITEST ? 0 : Number(env.HATCHABOT_USAGE_SAMPLE_MS ?? 600_000),
    pausedReply: env.VITEST ? 0 : 60_000,
    google: sweepsOn ? 10 * 60_000 : 0,
    opsDrift: env.NODE_ENV !== 'test' ? Number(env.HATCHABOT_OPS_DRIFT_MS) || 10 * 60_000 : 0,
    limitsCheckFile: env.VITEST ? undefined : join(databaseDir(), 'limits-check.json'),
    searchRecheckOn: () => !env.VITEST,
    limits: sweepsOn ? {
      bootMs: Number(env.HATCHABOT_SWAP_BOOT_MS) || 45_000,
      everyMs: Number(env.HATCHABOT_SWAP_PROBE_MS) || 10 * 60_000,
    } : undefined,
    searchCheck: checkEveryMs > 0 ? checkEveryMs : undefined,
    searchTick: env.VITEST ? 0 : 10 * 60_000,
    pinSweepDelay: sweepsOn ? Number(env.HATCHABOT_PINS_BOOT_MS) || 60_000 : undefined,
    /** Between looks at a started agent's gateway before its waiting app install (afterStart.ts). */
    upPoll: env.VITEST ? 20 : 5000,
  };
}

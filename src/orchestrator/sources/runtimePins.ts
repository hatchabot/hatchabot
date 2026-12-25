import { servicePass, type AppShutdown } from '../../util/appShutdown.js';
/**
 * Stale runtime pins. Before setup tokens, a subscription agent ran its turns
 * through the Claude Code CLI (`agentRuntime: claude-cli` on its models), and
 * OpenClaw pins that runtime on every session it served. The pin outlives the
 * switch: a rebuild re-seeds the config (token profile, no claude-cli runtime)
 * but the sessions keep asking for the CLI, which is no longer logged in —
 * "Not logged in · Please run /login" (one agent, 2026-09-27, silent
 * since 09-11; four agents on the Spark). OpenClaw's doctor sees it ("stale
 * Anthropic session routing state") but repairs it only at a prompt, and the
 * seed runs it non-interactively.
 *
 * So, once the gateway answers: every session pinned to a runtime the config no
 * longer names is patched back to configured routing (`agentRuntime: null`).
 * Pins the config still names (a machine-login profile does ride claude-cli)
 * and locked sessions are left alone.
 */
import type { RuntimeProvider } from '../../providers/provider.js';
import type { Store } from '../../store/store.js';

export interface RuntimePin { key: string; runtime: string; locked: boolean }
type Log = (event: string, detail: Record<string, unknown>) => void;

interface ListedSession {
  key?: string;
  runtimeSelectionLocked?: boolean;
  agentRuntime?: string | { id?: string; source?: string } | null;
}

/** sessions.list answers at most this many rows a call; beyond it, the next pages by offset. */
const PAGE = 500;
const MAX_PAGES = 40;

/**
 * Sessions whose own entry names a runtime (OpenClaw calls an unpinned one
 * `implicit`). Every page: read once with limit 500, a stale pin on the 501st
 * conversation was never seen (report B27, 2026-10-22). The first page is
 * asked exactly as before; a later page that cannot be read is logged and the
 * pins found so far still count.
 */
export async function listRuntimePins(provider: RuntimeProvider, runtimeRef: string, slug: string, log: Log = () => {}): Promise<RuntimePin[]> {
  const out: RuntimePin[] = [];
  const seen = new Set<string>();
  for (let page = 0; page < MAX_PAGES; page++) {
    const params = page ? { agentId: slug, limit: PAGE, offset: page * PAGE } : { agentId: slug, limit: PAGE };
    let sessions: ListedSession[];
    try {
      const res = await provider.exec(runtimeRef,
        ['gateway', 'call', 'sessions.list', '--json', '--params', JSON.stringify(params)],
        { timeoutMs: 30_000 });
      if (res.code !== 0) throw new Error(`sessions.list failed: ${(res.stderr || res.stdout).slice(0, 200)}`);
      sessions = (JSON.parse(res.stdout) as { sessions?: ListedSession[] }).sessions ?? [];
    } catch (err) {
      if (!page) throw err;
      // A later page's call that threw, or an answer that is not its list,
      // as a refused one: it rejected the whole listing, and the stale pins
      // the pages before had found were never cleared (HB-1010).
      log('runtime.pin_failed', { error: `conversations after the first ${page * PAGE} could not be read: ${String((err as Error)?.message ?? err).replace(/^sessions\.list failed: /, '').slice(0, 160)}` });
      break;
    }
    let fresh = 0;
    for (const s of sessions) {
      if (!s.key || seen.has(s.key)) continue;
      seen.add(s.key); fresh++;
      const rt = s.agentRuntime;
      const id = typeof rt === 'string' ? rt : rt?.id;
      const source = typeof rt === 'string' ? 'session-key' : rt?.source;
      if (!id || source === 'implicit') continue;
      out.push({ key: s.key, runtime: id, locked: s.runtimeSelectionLocked === true });
    }
    // A short page is the last; one with nothing new is a gateway that ignores offset.
    if (sessions.length < PAGE || !fresh) break;
  }
  return out;
}

/**
 * The runtimes the config names on its models — plus OpenClaw's own, always
 * fine. Undefined when the config could not be read: "names nothing extra"
 * would make a valid claude-cli pin look stale and clear it (#72).
 */
export async function configuredRuntimes(provider: RuntimeProvider, runtimeRef: string): Promise<Set<string> | undefined> {
  const ids = new Set(['openclaw']);
  const res = await provider.exec(runtimeRef, ['config', 'get', 'agents.defaults.models', '--json'], { timeoutMs: 30_000 });
  if (res.code !== 0) return undefined;
  if (!res.stdout.trim()) return ids; // read, and no models set
  try {
    const models = JSON.parse(res.stdout) as Record<string, { agentRuntime?: { id?: string } } | null>;
    for (const m of Object.values(models ?? {})) if (m?.agentRuntime?.id) ids.add(m.agentRuntime.id);
  } catch { return undefined; }
  return ids;
}

/** Patch every stale pin back to configured routing. Returns the session keys it cleared. */
export async function clearStaleRuntimePins(provider: RuntimeProvider, runtimeRef: string, slug: string, log: Log = () => {}): Promise<string[]> {
  const pins = (await listRuntimePins(provider, runtimeRef, slug, log)).filter((p) => !p.locked);
  if (!pins.length) return [];
  const allowed = await configuredRuntimes(provider, runtimeRef);
  // Unread, nothing is judged stale: the next start or rebuild looks again.
  if (!allowed) { log('runtime.pin_check_skipped', { why: 'its config could not be read' }); return []; }
  const stale = pins.filter((p) => !allowed.has(p.runtime));
  const cleared: string[] = [];
  for (const p of stale) {
    const res = await provider.exec(runtimeRef,
      ['gateway', 'call', 'sessions.patch', '--json', '--params', JSON.stringify({ key: p.key, agentId: slug, agentRuntime: null })],
      { timeoutMs: 30_000 });
    let ok = false;
    try { ok = res.code === 0 && (JSON.parse(res.stdout) as { ok?: boolean }).ok === true; } catch { ok = false; }
    if (ok) cleared.push(p.key);
    else log('runtime.pin_failed', { session: p.key, runtime: p.runtime, error: (res.stderr || res.stdout).slice(0, 200) });
  }
  if (cleared.length) log('runtime.pins_cleared', { sessions: cleared, runtime: [...new Set(stale.map((p) => p.runtime))].join(', ') });
  return cleared;
}

/**
 * The same, after a start or a wake: wait for the gateway first (up to ~2 min), then clear. Never throws.
 * `stopped`: the service stopping ends the wait (its `sleep` should end with it): a gateway that stayed
 * unhealthy held the stop's drain to its deadline (HB-1698 review).
 */
export async function clearStaleRuntimePinsWhenUp(provider: RuntimeProvider, runtimeRef: string, slug: string, log: Log = () => {},
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)), attempts = 24, stopped?: AbortSignal): Promise<string[]> {
  try {
    for (let i = 0; i < attempts && !stopped?.aborted; i++) {
      const st = await provider.status(runtimeRef).catch(() => undefined);
      if (st?.phase === 'running' && st.healthy) return await clearStaleRuntimePins(provider, runtimeRef, slug, log);
      if (st?.phase === 'stopped' || st?.phase === 'error') return [];
      await sleep(5000); // a fleet start is many of these at once: not one docker inspect a second each
    }
  } catch (err) {
    log('runtime.pin_failed', { error: String(err).slice(0, 200) });
  }
  return [];
}

/**
 * Once per boot, the running fleet on this machine: sessions pinned to a
 * runtime the config no longer names (the agents that switched from a
 * machine login to a setup token kept asking for the CLI). Each agent is
 * waited for (a host reboot brings 45 gateways up slowly), three at a time,
 * and a failure is on its trail rather than swallowed (HB-0374). It runs
 * `delayMs` after the start, its timer `unref()`'d; with no `delayMs` there
 * is no sweep (registerRoutes leaves it out under test). registerRoutes
 * passes HATCHABOT_PINS_BOOT_MS: unset, 0 or not a number is a minute; a
 * negative number is at once (the timer's shortest wait). `stop()` clears
 * it at shutdown, as every other service's timers are: it was a bare timer
 * of registerRoutes, never cleared, until HB-1619.
 */
export interface BootPinSweep {
  /** Clear the timer, if the sweep has not begun. */
  stop(): void;
}

export interface BootPinSweepDeps {
  shutdown?: AppShutdown;
  store: Pick<Store, 'localHostId' | 'listAllActiveAgents'>;
  /** The runtime provider of a host (this machine, or a runner). Throws on an unknown host. */
  providerFor: (hostId: string) => RuntimeProvider;
  /** A line to the log AND to the agent's timeline. */
  trace: (agentId?: string) => Log;
  /** The server's log. */
  warn: (detail: Record<string, unknown>, msg: string) => void;
  /** How long after the start, in ms, as setTimeout takes it (below 1: at once); undefined: no sweep. */
  delayMs: number | undefined;
}

export function createBootPinSweep(deps: BootPinSweepDeps): BootPinSweep {
  const { store, providerFor, trace, warn } = deps;
  const sweep = async () => {
    const local = store.localHostId();
    const queue = store.listAllActiveAgents().filter((a) => a.state === 'RUNNING' && !!a.runtimeRef && a.hostId === local);
    const worker = async () => {
      for (let a = queue.shift(); a; a = queue.shift()) {
        const cleared = await clearStaleRuntimePinsWhenUp(providerFor(a.hostId), a.runtimeRef!, a.slug, (e, d) => trace(a.id)(e, d));
        if (cleared.length) warn({ agent: a.slug, sessions: cleared }, 'stale runtime pins cleared');
      }
    };
    await Promise.all([worker(), worker(), worker()]);
  };
  const timer = deps.delayMs !== undefined ? setTimeout(servicePass(deps.shutdown, () =>
    sweep().catch((err) => warn({ err: String(err) }, 'runtime.pin_sweep_failed'))), deps.delayMs) : undefined;
  timer?.unref();
  return { stop: () => { if (timer) clearTimeout(timer); } };
}

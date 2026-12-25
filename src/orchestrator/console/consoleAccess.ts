import { trackedWork } from '../../util/appShutdown.js';
import { createHash } from 'node:crypto';
import type { Agent } from '../../domain/types.js';
import type { RuntimeProvider } from '../../providers/provider.js';
import type { Store } from '../../store/store.js';
import { privateConfigBatch } from '../../openclaw/configWriter.js';
import {
  CONSOLE_USER_HEADER, OWNER_ROLE, NO_PROXY_YET, consoleIdentity, guestConsoleSessionKey, isConsoleIdentity,
} from '../../openclaw/consoleIdentity.js';
import { coalescer } from '../../util/queues.js';

/**
 * The running side of the console with identities (openclaw/consoleIdentity.ts):
 * which agents have it, keeping each gateway's list of names in step with who
 * may use it, giving the owner's profile the owner role, and ending a removed
 * guest's open connection.
 */

/** Off switch for a quick rollback: HATCHABOT_CONSOLE_IDENTITY=off builds token consoles again (on the next rebuild). */
export function consoleIdentityEnabled(): boolean {
  return (process.env.HATCHABOT_CONSOLE_IDENTITY ?? '').trim().toLowerCase() !== 'off';
}

/** The people besides the owner who may use the console: active members the owner gave web chat. */
export function consoleGuests(store: Store, agent: Pick<Agent, 'id' | 'ownerId'>): Array<{ userId: string; displayName?: string }> {
  return store.listMemberships(agent.id)
    .filter((m) => m.status === 'active' && m.webChat && m.userId !== agent.ownerId)
    .map((m) => ({ userId: m.userId, displayName: m.displayName }));
}

/** The names the gateway must admit: the owner's, then each guest's. */
export function consoleAllowUsers(store: Store, agent: Pick<Agent, 'id' | 'ownerId'>, secret: string): string[] {
  return [consoleIdentity(secret, 'owner', agent.ownerId), ...consoleGuests(store, agent).map((g) => consoleIdentity(secret, 'guest', g.userId))];
}

/**
 * Read in the container: the gateway's auth mode, its current names and
 * trusted proxies, and the container's default route (the address Hatchabot's
 * connections arrive from — the agent network's gateway). A node one-shot, not
 * the CLI: it runs on every console open that is not cached.
 */
export const CONSOLE_STATE_SCRIPT = String.raw`
const fs = require("fs");
let c = {}; try { c = JSON.parse(fs.readFileSync((process.env.OPENCLAW_STATE_DIR || "/home/node/.openclaw") + "/openclaw.json", "utf8")); } catch {}
const g = c.gateway || {}, a = g.auth || {};
let route = "";
try {
  for (const l of fs.readFileSync("/proc/net/route", "utf8").split(String.fromCharCode(10)).slice(1)) {
    const f = l.trim().split(/\s+/);
    if (f[1] === "00000000" && /^[0-9A-Fa-f]{8}$/.test(f[2] || "") && f[2] !== "00000000") { const h = f[2]; route = [6, 4, 2, 0].map((i) => parseInt(h.slice(i, i + 2), 16)).join("."); break; }
  }
} catch {}
process.stdout.write(JSON.stringify({
  mode: String(a.mode || (a.token ? "token" : a.password ? "password" : "none")),
  allowUsers: (a.trustedProxy && Array.isArray(a.trustedProxy.allowUsers)) ? a.trustedProxy.allowUsers : [],
  trustedProxies: Array.isArray(g.trustedProxies) ? g.trustedProxies : [],
  roles: !!g.roles,
  route,
}));
`;

export interface ConsoleState {
  /** 'identity': the console with identities; 'token': as before (not rebuilt yet, or an older OpenClaw). */
  mode: 'identity' | 'token';
  allowUsers: string[];
  trustedProxies: string[];
  route?: string;
}

export function parseConsoleState(stdout: string): ConsoleState | undefined {
  try {
    const j = JSON.parse(stdout) as { mode?: string; allowUsers?: unknown; trustedProxies?: unknown; roles?: boolean; route?: string };
    const strings = (x: unknown) => (Array.isArray(x) ? x.filter((s): s is string => typeof s === 'string') : []);
    return {
      mode: j.mode === 'trusted-proxy' && j.roles ? 'identity' : 'token',
      allowUsers: strings(j.allowUsers),
      trustedProxies: strings(j.trustedProxies),
      ...(typeof j.route === 'string' && /^\d{1,3}(\.\d{1,3}){3}$/.test(j.route) ? { route: j.route } : {}),
    };
  } catch {
    return undefined;
  }
}

/** The config edit that brings names and proxies in step; undefined when they already are. */
export function consoleSyncBatch(state: ConsoleState, want: string[]): Array<{ path: string; value: unknown }> | undefined {
  const ops: Array<{ path: string; value: unknown }> = [];
  const have = new Set(state.allowUsers);
  if (want.length !== state.allowUsers.length || want.some((u) => !have.has(u))) {
    ops.push({ path: 'gateway.auth.trustedProxy.allowUsers', value: want });
  }
  // The address connections really arrive from, kept with whatever else was
  // set (the placeholder of a build that did not know it is dropped).
  if (state.route && !state.trustedProxies.includes(state.route)) {
    ops.push({ path: 'gateway.trustedProxies', value: [...state.trustedProxies.filter((p) => p !== NO_PROXY_YET), state.route] });
  }
  return ops.length ? ops : undefined;
}

type Gateway = { host: string; port: number };

// OpenClaw creates UUID profiles plus its canonical gateway-owner profile.
function isGatewayProfileId(value: unknown): value is string {
  return typeof value === 'string' && (value === 'gateway-owner' || /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value));
}

/**
 * One connection to an agent's gateway as a named person, from here — the
 * trusted proxy — with a handful of calls. Node's WebSocket (undici) takes
 * headers. The backend client id with no device: only identity grants apply,
 * which is exactly the owner's operator.admin.
 */
export async function gatewayCallAs(
  gw: Gateway, identity: string, calls: Array<[string, unknown]>, timeoutMs = 8000,
): Promise<{ scopes: string[]; results: Array<{ ok: boolean; payload?: any; error?: any }> }> {
  const WS = (globalThis as { WebSocket?: any }).WebSocket;
  if (typeof WS !== 'function') throw new Error('this Node has no WebSocket client');
  return await new Promise((resolve, reject) => {
    const ws = new WS(`ws://${gw.host}:${gw.port}/`, { headers: { [CONSOLE_USER_HEADER]: identity, 'x-forwarded-for': '198.51.100.1' } });
    const timer = setTimeout(() => done(() => reject(new Error('the gateway did not answer in time'))), timeoutMs);
    const pending = new Map<string, (f: any) => void>();
    let n = 0;
    const call = (method: string, params: unknown) => new Promise<any>((res) => {
      const id = `hb${++n}`;
      pending.set(id, res);
      ws.send(JSON.stringify({ type: 'req', id, method, params }));
    });
    // Once only, and the handlers off before the close: closing a socket that
    // never opened fires its close event right there, which called done, which
    // closed again — until the stack ran out, an uncaught exception that can
    // stop the control plane (every Node 22; seen in CI, 2026-10-06).
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.onerror = ws.onclose = ws.onmessage = null;
      try { ws.close(); } catch { /* */ }
      fn();
    };
    ws.onerror = () => done(() => reject(new Error('could not reach the gateway')));
    ws.onclose = () => done(() => reject(new Error('the gateway closed the connection')));
    ws.onmessage = async (ev: { data: unknown }) => {
      try {
        let f: any; try { f = JSON.parse(String(ev.data)); } catch { return; }
        if (!f || typeof f !== 'object' || Array.isArray(f)) {
          done(() => reject(new Error('the gateway sent an invalid response')));
          return;
        }
        if (f.type === 'event' && f.event === 'connect.challenge') {
          const hello = await call('connect', {
            minProtocol: 4, maxProtocol: 4,
            client: { id: 'gateway-client', version: 'hatchabot', platform: process.platform, mode: 'backend', displayName: 'Hatchabot' },
            role: 'operator', scopes: [], caps: [],
          });
          if (!hello.ok) { ws.onclose = null; done(() => reject(new Error('the gateway refused the console handshake'))); return; }
          const scopes: string[] = Array.isArray(hello.payload?.auth?.scopes) ? hello.payload.auth.scopes : [];
          const results: Array<{ ok: boolean; payload?: any; error?: any }> = [];
          for (const [m, p] of calls) {
            const r = await call(m, p);
            results.push({ ok: !!r.ok, payload: r.payload, error: r.error });
          }
          ws.onclose = null;
          done(() => resolve({ scopes, results }));
          return;
        }
        if (f.type === 'res' && pending.has(f.id)) {
          if (f.ok && f.payload?.status === 'accepted') return;
          const r = pending.get(f.id)!; pending.delete(f.id); r(f);
        }
      } catch {
        // WebSocket dispatch does not await async handlers. A send failure or
        // malformed frame must reject this operation, never the whole process.
        done(() => reject(new Error('the gateway could not complete the console handshake')));
      }
    };
  });
}

export interface ConsoleAccessDeps {
  store: Store;
  providerFor: (hostId: string) => RuntimeProvider;
  /** Where Hatchabot reaches the agent's gateway (its loopback port, or a runner's tunnel). */
  gatewayAddr: (agent: Agent) => Promise<Gateway | undefined>;
  trace?: (agentId: string) => (event: string, detail: Record<string, unknown>) => void;
  /** How long to wait for a new list of names to take effect at the gateway (default 20 s). */
  reloadWaitMs?: number;
}

export type ConsoleReady =
  | { mode: 'token' }
  | { mode: 'identity' }
  /** identity: the gateway IS an identity one (so the owner is still sent as a named person), it just is not in step. */
  | { mode: 'unavailable'; reason: string; identity?: boolean };

/**
 * Why the gateway is being brought in step, for the activity trail. The list
 * of names is changed when access changes (a grant, a removal, a start) —
 * never, in the normal course, when someone opens the console: changing it
 * reloads the gateway's auth, and every open console (the owner's too)
 * reconnects (2026-09-30).
 */
export type ConsoleSyncReason = 'open' | 'grant' | 'removal' | 'start';

/** A guest's open console (trackGuest). */
interface GuestConsole {
  userId: string;
  /** Close it at once (dropGuests, the sweep). */
  destroy: () => void;
  /** Still waiting for the gateway to answer its connect. */
  connecting?: () => boolean;
  /** When the person was last active there (performance.now()); while it connects, when that began. */
  lastActive?: () => number;
  /** Close it to make room for a newer one (promiseRoom); destroy when not given. */
  evict?: () => void;
  /** Its forget function (trackGuest's). */
  forget?: () => void;
  /** Promised as the room a new console takes (promiseRoom): counted as gone, though not closed yet. */
  promised?: boolean;
}

/** Room promised to a guest's new console at the door (ConsoleAccess.promiseRoom). */
export interface RoomPromise {
  /**
   * The new one has connected: the console promised is closed, and the
   * agent it was on returned (`closed`). Nothing is closed when it has gone
   * meanwhile (its place is free), nor when it has been used since or is
   * being answered: then `refused`, and the new one should give way.
   */
  keep(): { closed?: string; refused?: boolean };
  /** The new one did not connect (it failed, timed out, or the guest left): nothing is closed, and the room goes back. */
  release(): void;
}

/** A guest's new console at the door (ConsoleAccess.admitGuest): the limits it is held to, and what the caller has open for it. */
export interface GuestDoor {
  /** How many consoles one guest may have open at once, connecting ones among them (MAX_GUEST_CONSOLES). */
  max: number;
  /** How long a connected one must have gone unused before it may be closed to make room (GUEST_IDLE_TO_CLOSE_MS). */
  idleFor: number;
  /** One unused for less than this may be closed for room at most once in this long (GUEST_ROOM_EVERY_MS). */
  every: number;
  /** How long it may take to connect, from the door (GUEST_CONNECT_TIMEOUT_MS). */
  connectTimeoutMs: number;
  /** Close what it has open: the browser's socket, the request to the gateway, the gateway's socket once there is one. */
  destroy: () => void;
  /** It did not connect within connectTimeoutMs (said before it is closed, for the log). */
  timedOut?: () => void;
}

/** What a connected guest console is asked by the door's rules: whether it is being answered, and to close (GuestSplice). */
export interface GuestLine {
  answering(): boolean;
  close(code: number, reason: string): void;
}

/** A guest's console let in at the door (ConsoleAccess.admitGuest). */
export interface GuestAdmission {
  /** When the person last used it (performance.now()): when it was let in, until `used` says. */
  readonly usedAt: number;
  /** The person used it at `at` (performance.now()). */
  used(at: number): void;
  /**
   * The gateway answered and the console is spliced (`line`): its time to
   * connect stops, it is no longer connecting, and the console promised as its
   * room is closed (`closed`: the agent that one was on). `refused`: that one
   * was used again meanwhile, so this one gives way: it is forgotten here, and
   * the caller closes it.
   */
  connected(line: GuestLine): { closed?: string; refused?: boolean };
  /** It ended, connected or not (its socket closed): forgotten, its time to connect stopped, the room promised for it given back, and what it has open closed. */
  closed(): void;
}

/**
 * Per process: what each agent's gateway runs, and whether it has been
 * brought in step. Cheap to ask: a state read is cached for 15 s, a
 * successful sync for a minute (or until the names it was made for change).
 */
export class ConsoleAccess {
  readonly #deps: ConsoleAccessDeps;
  readonly #state = new Map<string, { key: string; provider: RuntimeProvider; at: number; state: ConsoleState | undefined }>();
  readonly #ready = new Map<string, { key: string; provider: RuntimeProvider; at: number }>();
  /** One run per agent at a time (a coalescer), about the list of people it was started for. */
  readonly #inflight = coalescer<ConsoleReady, string>();
  readonly #named = new Map<string, number>();
  /** Open guest consoles, so a removal ends them at once. */
  readonly #sockets = new Map<string, Set<GuestConsole>>();
  /** What each guest's open consoles hold together, kept by their changes (addGuestHeld). */
  readonly #held = new Map<string, number>();
  #sweep?: NodeJS.Timeout;
  /** Set by `stop`: readiness under way ends at its next step, writing nothing more and opening no connection (HB-1698). */
  #stopped = false;

  constructor(deps: ConsoleAccessDeps) {
    this.#deps = deps;
  }

  /** What the agent's gateway was built with (cached briefly). */
  async state(agent: Agent): Promise<ConsoleState | undefined> {
    if (!agent.runtimeRef || agent.state !== 'RUNNING') return undefined;
    const key = `${agent.hostId}|${agent.runtimeRef}|${agent.updatedAt}`;
    const provider = this.#deps.providerFor(agent.hostId);
    const c = this.#state.get(agent.id);
    if (c && c.key === key && c.provider === provider && Date.now() - c.at < 15_000) return c.state;
    const res = await provider
      // Run the fixed probe over stdin: a shared temporary filename could
      // follow an agent-created symlink or disappear under another reader.
      .execShell(agent.runtimeRef, `node - <<'HB_CONSOLE_STATE_JS'\n${CONSOLE_STATE_SCRIPT}\nHB_CONSOLE_STATE_JS`, { timeoutMs: 15_000 })
      .catch(() => undefined);
    const state = res && res.code === 0 ? parseConsoleState(res.stdout) : undefined;
    this.#state.set(agent.id, { key, provider, at: Date.now(), state });
    return state;
  }

  /** Forget what is known of an agent (it was rebuilt, restarted, or its people changed). */
  invalidate(agentId: string): void {
    this.#state.delete(agentId);
    this.#ready.delete(agentId);
  }

  /**
   * Bring the agent's gateway in step: its names (the owner and every current
   * guest), its trusted proxy, and the owner role on the owner's profile. A
   * token gateway needs nothing.
   *
   * Called where access CHANGES — a web chat grant (invite or switch), a
   * removal, a start — so the reload a new list of names costs happens while
   * no guest is connected yet; at a console open it then only verifies. An
   * open that finds the list out of step anyway (the agent was stopped when
   * access changed, or that sync failed) still fixes it, and waits for the
   * reload to land before letting anyone in.
   *
   * A call for the list a run in flight was started for shares that run; a
   * call for a newer list waits for it and runs again, so a grant made while
   * an older run is in flight is never answered by the older list.
   */
  async ensureReady(agent: Agent, why: ConsoleSyncReason = 'open'): Promise<ConsoleReady> {
    const key = this.#namesKey(agent);
    const running = this.#inflight.get(agent.id);
    if (running && this.#inflight.about(agent.id) === key) return running;
    // For another list: after the one under way, and the agent's run from now.
    const before = running ? running.catch(() => undefined) : Promise.resolve(undefined);
    this.#inflight.forget(agent.id);
    return this.#inflight.run(agent.id, () => trackedWork(() => before.then(() => this.#ensure(agent, why))), key);
  }

  /** What a run is for: the agent's container and the names its gateway must admit now. */
  #namesKey(agent: Agent): string {
    const want = agent.gatewayToken ? consoleAllowUsers(this.#deps.store, agent, agent.gatewayToken) : [];
    return `${agent.hostId}|${agent.runtimeRef}|${createHash('sha256').update(want.join(',')).digest('hex')}`;
  }

  /**
   * After a start or a wake, once its gateway answers: bring the names in
   * step if access changed while it was down (a grant to a stopped or
   * sleeping agent could not reach its gateway). Only the state read when
   * nothing changed — no connection, no CLI — so a fleet start stays cheap.
   */
  async syncWhenUp(agentId: string, opts: { attempts?: number; sleep?: (ms: number) => Promise<void>; stopped?: AbortSignal } = {}): Promise<ConsoleReady | undefined> {
    const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    // `stopped`: the service stopping ends the wait (its `sleep` should end
    // with it): a gateway that stayed unhealthy held the stop's drain to its
    // deadline (HB-1698 review).
    for (let i = 0; i < (opts.attempts ?? 24) && !opts.stopped?.aborted; i++) {
      const a = this.#deps.store.getAgent(agentId);
      if (!a || a.state === 'DELETED' || !a.runtimeRef || !a.gatewayToken || a.ops) return undefined;
      if (a.state === 'RUNNING') {
        const st = await this.#deps.providerFor(a.hostId).status(a.runtimeRef).catch(() => undefined);
        if (st?.phase === 'stopped' || st?.phase === 'error') return undefined;
        if (st?.phase === 'running' && st.healthy) {
          this.invalidate(a.id);
          const state = await this.state(a);
          if (!state || state.mode !== 'identity') return undefined;
          const batch = consoleSyncBatch(state, consoleAllowUsers(this.#deps.store, a, a.gatewayToken));
          if (!batch?.some((b) => b.path === 'gateway.auth.trustedProxy.allowUsers')) return undefined;
          return this.ensureReady(a, 'start');
        }
      }
      await sleep(5000); // a fleet start is many of these at once: not one docker inspect a second each
    }
    return undefined;
  }

  async #ensure(agent: Agent, why: ConsoleSyncReason): Promise<ConsoleReady> {
    if (!agent.gatewayToken) return { mode: 'unavailable', reason: 'no console' };
    const provider = this.#deps.providerFor(agent.hostId);
    const want = consoleAllowUsers(this.#deps.store, agent, agent.gatewayToken);
    // Access can be revoked while a Docker probe or gateway call is pending.
    // Additions may finish this safe older pass and queue their own sync; a
    // removal or lifecycle change must stop any subsequent privileged writes.
    // So must a stop (HB-1698): a probe that returns after it writes nothing
    // and opens no connection to the gateway.
    const current = () => {
      if (this.#stopped) return false;
      const fresh = this.#deps.store.getAgent(agent.id);
      if (!fresh || fresh.state !== 'RUNNING' || fresh.ownerId !== agent.ownerId || fresh.hostId !== agent.hostId ||
          fresh.runtimeRef !== agent.runtimeRef || fresh.gatewayToken !== agent.gatewayToken || fresh.updatedAt !== agent.updatedAt) return false;
      try { if (this.#deps.providerFor(fresh.hostId) !== provider) return false; } catch { return false; }
      const allowed = new Set(consoleAllowUsers(this.#deps.store, fresh, fresh.gatewayToken!));
      return want.every((identity) => allowed.has(identity));
    };
    const changed = (): ConsoleReady => (this.#stopped
      ? { mode: 'unavailable', reason: 'Hatchabot is stopping; try again in a moment' }
      : { mode: 'unavailable', reason: 'its console access changed while preparing it; try again', identity: true });
    if (!current()) return changed();
    const readyKey = `${agent.hostId}|${agent.runtimeRef}|${agent.updatedAt}|${createHash('sha256').update(want.join(',')).digest('hex')}`;
    const r = this.#ready.get(agent.id);
    // A minute at most: a rebuild by another release, or a hand edit, is noticed soon.
    if (r && r.key === readyKey && r.provider === provider && Date.now() - r.at < 60_000) return { mode: 'identity' };
    const state = await this.state(agent);
    if (!current()) return changed();
    if (!state) return { mode: 'unavailable', reason: 'its gateway settings could not be read' };
    if (state.mode === 'token') return { mode: 'token' };
    const trace = this.#deps.trace?.(agent.id);
    const batch = consoleSyncBatch(state, want);
    // Names the gateway does not admit yet: the reload must have landed before they connect.
    const added = want.filter((u) => !state.allowUsers.includes(u));
    if (batch) {
      let res;
      try {
        res = await provider.execShell(agent.runtimeRef!, privateConfigBatch(JSON.stringify(batch)), { secret: true, imageShell: true, timeoutMs: 60_000 });
      } finally {
        // Even a stale or failed write may have reached the gateway before the next sync.
        this.invalidate(agent.id);
      }
      if (!current()) return changed();
      trace?.('console.names_synced', { ok: res.code === 0, names: want.length, paths: batch.map((b) => b.path), why });
      if (res.code !== 0) return { mode: 'unavailable', reason: 'its gateway would not take the list of people', identity: true };
    }
    const gw = await this.#deps.gatewayAddr(agent);
    if (!current()) return changed();
    if (!gw) return { mode: 'unavailable', reason: 'its gateway is not reachable', identity: true };
    const owner = consoleIdentity(agent.gatewayToken, 'owner', agent.ownerId);
    if (batch && added.length) {
      // The edit reloads the gateway's auth a moment later. Until then a new
      // name is still refused — the "unauthorized" a new guest's first open
      // met. Wait until the gateway admits one of them (a connection with no
      // device and no scopes: it reads nothing and changes nothing).
      if (!(await this.#admitted(gw, added.find((u) => u !== owner) ?? added[0]!, current))) {
        trace?.('console.unavailable', { reason: 'the new list of people did not take effect in time' });
        return { mode: 'unavailable', reason: 'its gateway did not take the new list of people in time — try again in a moment', identity: true };
      }
    }
    // A reload after the edit above closes and reopens the gateway's doors:
    // give it a moment rather than failing the owner's first open.
    let scopes: string[] | undefined;
    let lastErr = '';
    for (let i = 0; i < (batch ? 8 : 2) && !scopes; i++) {
      if (i) await new Promise((res) => setTimeout(res, 500));
      if (!current()) return changed();
      try { scopes = (await gatewayCallAs(gw, owner, [])).scopes; } catch (e) { lastErr = (e as Error).message; }
    }
    if (!current()) return changed();
    if (!scopes) {
      trace?.('console.unavailable', { reason: lastErr.slice(0, 200) });
      return { mode: 'unavailable', reason: `its gateway refused the console (${lastErr.slice(0, 120)})`, identity: true };
    }
    if (!scopes.includes('operator.admin')) {
      // First open since the build: the owner's profile exists now (that
      // connection made it) and gets the owner role, from inside the
      // container where the CLI holds the gateway password. Anyone else
      // holding the owner role (a previous owner) loses it.
      const ok = await this.#assignOwnerRole(provider, agent.runtimeRef!, owner, current);
      if (!current()) return changed();
      trace?.('console.owner_role', { ok });
      if (ok) {
        try { scopes = (await gatewayCallAs(gw, owner, [])).scopes; } catch { /* checked below */ }
      }
      if (!scopes?.includes('operator.admin')) return { mode: 'unavailable', reason: 'the owner role could not be set on its gateway', identity: true };
    }
    if (!current()) return changed();
    this.#ready.set(agent.id, { key: readyKey, provider, at: Date.now() });
    return { mode: 'identity' };
  }

  /** Does the gateway admit this name yet? Asked every 300 ms until it does, for up to `reloadWaitMs`. */
  async #admitted(gw: Gateway, identity: string, current: () => boolean): Promise<boolean> {
    const until = Date.now() + (this.#deps.reloadWaitMs ?? 20_000);
    for (;;) {
      if (!current()) return false;
      try { await gatewayCallAs(gw, identity, [], 5000); return current(); } catch { /* not yet */ }
      if (Date.now() >= until) return false;
      await new Promise((r) => setTimeout(r, 300));
    }
  }

  async #assignOwnerRole(provider: RuntimeProvider, runtimeRef: string, owner: string, current: () => boolean): Promise<boolean> {
    const list = await provider.exec(runtimeRef, ['gateway', 'call', 'users.list', '--params', '{}', '--json'], { timeoutMs: 30_000 });
    if (!current() || list.code !== 0) return false;
    let profiles: Array<{ id?: string; emails?: string[]; role?: string | null }> = [];
    try { profiles = (JSON.parse(list.stdout) as { profiles?: typeof profiles }).profiles ?? []; } catch { return false; }
    if (!Array.isArray(profiles)) return false;
    const mine = profiles.find(p => Array.isArray(p?.emails) && p.emails.some(e => typeof e === 'string' && e.toLowerCase() === owner.toLowerCase()));
    if (!mine) return false;
    const formerOwners = profiles.filter(p => p?.role === OWNER_ROLE && p.id !== mine.id);
    // Check the whole repair before the first write. A failed demotion must also stop the grant.
    if (![mine, ...formerOwners].every(p => isGatewayProfileId(p.id))) return false;
    for (const p of formerOwners) {
      const removed = await provider.exec(runtimeRef, ['gateway', 'call', 'users.setRole', '--params', JSON.stringify({ profileId: p.id, role: null }), '--json'], { timeoutMs: 30_000 });
      if (!current() || removed.code !== 0 || removed.timedOut || removed.unreachable || removed.signalled || removed.volumeMissing) return false;
    }
    if (mine.role === OWNER_ROLE) return true;
    const set = await provider.exec(runtimeRef, ['gateway', 'call', 'users.setRole', '--params', JSON.stringify({ profileId: mine.id, role: OWNER_ROLE }), '--json'], { timeoutMs: 30_000 });
    return current() && set.code === 0;
  }

  /**
   * Give the owner readable names for the guests' sessions: each guest's
   * profile is named after them as a member, the owner's "Owner"
   * (best-effort; the names are only shown to the owner — a guest's view of
   * other people is scrubbed and the people-listing calls are refused).
   */
  nameGuests(agent: Agent, force = false): Promise<void> {
    return trackedWork(() => this.#nameGuests(agent, force));
  }

  async #nameGuests(agent: Agent, force: boolean): Promise<void> {
    if (!agent.gatewayToken) return;
    // At most every few minutes per agent, unless someone new just arrived.
    const last = this.#named.get(agent.id) ?? 0;
    if (!force && Date.now() - last < 5 * 60_000) return;
    this.#named.set(agent.id, Date.now());
    const gw = await this.#deps.gatewayAddr(agent).catch(() => undefined);
    if (!gw) return;
    const owner = consoleIdentity(agent.gatewayToken, 'owner', agent.ownerId);
    const names = new Map(consoleGuests(this.#deps.store, agent).map((g) => [consoleIdentity(agent.gatewayToken!, 'guest', g.userId), (g.displayName || '').trim().slice(0, 64)]));
    // The owner is "Owner", as OpenClaw calls its shared owner (the CLI's, Telegram's).
    names.set(owner, 'Owner');
    const { results } = await gatewayCallAs(gw, owner, [['users.list', {}]]);
    const profiles = (results[0]?.payload?.profiles ?? []) as Array<{ id: string; displayName?: string; emails?: string[] }>;
    const calls: Array<[string, unknown]> = [];
    for (const p of profiles) {
      const email = (p.emails ?? []).find((e) => isConsoleIdentity(e));
      const name = email ? names.get(email.toLowerCase()) : undefined;
      if (name && p.displayName !== name) calls.push(['users.setDisplayName', { profileId: p.id, displayName: name }]);
    }
    if (calls.length) await gatewayCallAs(gw, owner, calls);
  }

  /** Where a guest's console opens: their own conversation. */
  guestSessionKey(agent: Agent, userId: string): string {
    return guestConsoleSessionKey(agent.gatewayToken ?? '', agent.slug, userId);
  }

  /**
   * Remember an open guest console; returns its forget function. It works
   * once, and on the set it was added to: a second call (a socket and its
   * upstream both closing) must not drop a newer set, other consoles and all.
   */
  trackGuest(agentId: string, userId: string, destroy: () => void, more: Omit<GuestConsole, 'userId' | 'destroy' | 'forget'> = {}): () => void {
    let set = this.#sockets.get(agentId);
    if (!set) { set = new Set(); this.#sockets.set(agentId, set); }
    const mine = set;
    const entry: GuestConsole = { userId, destroy, ...more };
    mine.add(entry);
    this.#ensureSweep();
    let done = false;
    entry.forget = () => {
      if (done) return;
      done = true;
      mine.delete(entry);
      if (!mine.size && this.#sockets.get(agentId) === mine) this.#sockets.delete(agentId);
    };
    return entry.forget;
  }

  /**
   * A guest's consoles, in one pass over every open one (HB-0645): how many
   * of theirs are open and how many still connecting (one promised as room is
   * counted as neither), and their least recently active connected one unused
   * for `idleFor` ms at least, not promised already. Nobody else's console is
   * asked anything.
   */
  #look(userId: string, idleFor: number): { open: number; connecting: number; idlest?: { agentId: string; e: GuestConsole; at: number } } {
    const before = performance.now() - idleFor;
    let open = 0, connecting = 0;
    let idlest: { agentId: string; e: GuestConsole; at: number } | undefined;
    for (const [agentId, set] of this.#sockets) {
      for (const e of set) {
        if (e.userId !== userId || e.promised) continue;
        open++;
        if (e.connecting?.()) { connecting++; continue; }
        const at = e.lastActive?.() ?? 0;
        if (at <= before && (!idlest || at < idlest.at)) idlest = { agentId, e, at };
      }
    }
    return { open, connecting, idlest };
  }

  /** When room was last promised from one of each guest's consoles unused for under the window (performance.now()). */
  readonly #roomMade = new Map<string, number>();
  /** Whether a guest may have room made from one unused for under `every` ms: none was in the last `every`. */
  #roomDue(userId: string, every: number): boolean {
    const at = this.#roomMade.get(userId);
    return at === undefined || performance.now() - at >= every;
  }

  /**
   * Room for a guest's new console (MAX_GUEST_CONSOLES), promised at the
   * door: their least recently active connected console, on any agent, unused
   * for `idleFor` ms, is set aside, counted as gone from now on, so a second
   * new one cannot be let in on it too. Unused for `every` or more (a phone
   * that slept), it may always be; for less, only when none such was in the
   * last `every`, so idle tabs that reconnect cannot close each other in
   * turn. It is closed only once the new one has connected
   * (RoomPromise.keep); if that fails, nothing is (release). Undefined when
   * there is none to promise. admitGuest promises room itself; this is the
   * same rule on its own (for tests).
   */
  promiseRoom(userId: string, how: { idleFor: number; every: number }): RoomPromise | undefined {
    return this.#promise(userId, this.#look(userId, how.idleFor).idlest, how);
  }

  /** promiseRoom, with the least recently active console already found (#look). */
  #promise(userId: string, idlest: { agentId: string; e: GuestConsole; at: number } | undefined, how: { idleFor: number; every: number }): RoomPromise | undefined {
    const now = performance.now();
    for (const [u, at] of this.#roomMade) if (now - at >= how.every) this.#roomMade.delete(u); // expired ones go
    if (!idlest) return undefined;
    const dead = performance.now() - idlest.at >= how.every;
    if (!dead && !this.#roomDue(userId, how.every)) return undefined;
    const { agentId, e } = idlest;
    e.promised = true;
    const had = this.#roomMade.get(userId); // what the window was before this promise
    if (!dead) this.#roomMade.set(userId, now);
    let settled = false;
    /** Nothing closed: it is no longer promised, and the window is as it was before. */
    const giveBack = () => {
      e.promised = false;
      if (dead) return;
      if (had === undefined) this.#roomMade.delete(userId);
      else this.#roomMade.set(userId, had);
    };
    return {
      keep: () => {
        if (settled) return {};
        settled = true;
        if (!this.#sockets.get(agentId)?.has(e)) return {}; // gone meanwhile: its place is free
        if ((e.lastActive?.() ?? 0) > performance.now() - how.idleFor) { giveBack(); return { refused: true }; }
        e.promised = false;
        e.forget?.();
        try { (e.evict ?? e.destroy)(); } catch { /* already gone */ }
        return { closed: agentId };
      },
      release: () => {
        if (settled) return;
        settled = true;
        giveBack();
      },
    };
  }

  /**
   * Let a guest's new console in at the door, or refuse it (HB-0645). In this
   * order, from one look at their consoles (#look):
   *
   *  1. Counted from here, not once the gateway answers, connecting and
   *     connected together, so ones opened at the same moment are counted
   *     too. At most `max` may be connecting: one more is refused
   *     ('connecting'), before any room is looked for.
   *  2. With `max` open, room is promised (promiseRoom's rule), so the next
   *     one sees it taken; with none to promise it is refused ('full'), so
   *     tabs in use cannot close each other in turn. A browser gone without
   *     a word (a phone that slept) never locks them out: its console is the
   *     least recently active.
   *  3. Let in: it was last used now (`usedAt`), and counts as connecting
   *     until `connected`.
   *  4. It has `connectTimeoutMs` to connect: then `timedOut`, and it is
   *     closed. Until the gateway answers, its place is held by the request:
   *     closing the guest's socket (`closed`) aborts it too.
   *
   * A refused one is not counted, promises nothing and starts nothing. Once
   * connected, the console promised as its room is closed ("opened in
   * another tab", 1001); if it does not connect, nothing is, and the room
   * goes back. The caller calls `closed` when its socket closes.
   */
  admitGuest(agentId: string, userId: string, door: GuestDoor): { admitted: GuestAdmission; refused?: undefined } | { refused: 'connecting' | 'full'; admitted?: undefined } {
    const seen = this.#look(userId, door.idleFor);
    if (seen.connecting >= door.max) return { refused: 'connecting' };
    let room: RoomPromise | undefined;
    if (seen.open >= door.max) {
      room = this.#promise(userId, seen.idlest, door);
      if (!room) return { refused: 'full' };
    }
    let line: GuestLine | undefined;
    let usedAt = performance.now(); // a wall clock set forward makes nothing idle
    let timer: NodeJS.Timeout | undefined;
    // Not connected (it failed, timed out, or the guest left): the room promised goes back.
    const drop = () => { clearTimeout(timer); room?.release(); room = undefined; door.destroy(); };
    const forget = this.trackGuest(agentId, userId, drop, {
      connecting: () => !line,
      // Being answered (a reply streaming) is not idle.
      lastActive: () => line?.answering() ? performance.now() : usedAt,
      evict: () => { if (line) line.close(1001, 'opened in another tab'); else drop(); },
    });
    timer = setTimeout(() => { door.timedOut?.(); drop(); }, door.connectTimeoutMs);
    timer.unref?.();
    return {
      admitted: {
        get usedAt() { return usedAt; },
        used: (at) => { usedAt = at; },
        connected: (l) => {
          clearTimeout(timer);
          line = l;
          // Used again meanwhile (rare), the one promised stays, and this one gives way.
          const promised = room;
          room = undefined;
          const kept = promised?.keep() ?? {};
          if (kept.refused) forget();
          return kept;
        },
        closed: () => { forget(); drop(); },
      },
    };
  }

  /**
   * A guest's console holds `change` bytes more (less, when negative) than it
   * last said; returns what all their open consoles hold together
   * (GUEST_HELD_LIMIT). Each console gives all of it back when it closes.
   */
  addGuestHeld(userId: string, change: number): number {
    const n = Math.max(0, (this.#held.get(userId) ?? 0) + change);
    if (n) this.#held.set(userId, n); else this.#held.delete(userId);
    return n;
  }

  /**
   * How many guest consoles are open (for tests and the sweep); with
   * `userId`, that guest's (MAX_GUEST_CONSOLES). One promised as room for a
   * new one (promiseRoom) is not counted. `which`: all of them, or only those
   * still connecting.
   */
  openGuests(agentId?: string, userId?: string, which: 'all' | 'connecting' = 'all'): number {
    const sets = agentId ? [this.#sockets.get(agentId)] : [...this.#sockets.values()];
    let n = 0;
    for (const s of sets) {
      for (const e of s ?? []) {
        if (userId !== undefined && e.userId !== userId) continue;
        if (e.promised || (which === 'connecting' && !e.connecting?.())) continue;
        n++;
      }
    }
    return n;
  }

  /**
   * A person lost the console (removed, web chat turned off, the agent
   * deleted): close what they have open NOW, and take their name off the
   * gateway at the next sync. No userId: everyone on that agent.
   */
  dropGuests(agentId: string, userId?: string): number {
    this.#ready.delete(agentId);
    const set = this.#sockets.get(agentId);
    let n = 0;
    for (const e of [...(set ?? [])]) {
      if (userId && e.userId !== userId) continue;
      try { e.destroy(); } catch { /* already gone */ }
      set!.delete(e); n++;
    }
    return n;
  }

  /** Every 30 s: any open guest console whose person may no longer use it is closed (whatever path removed them). */
  sweepNow(): number {
    let n = 0;
    for (const [agentId, set] of this.#sockets) {
      const agent = this.#deps.store.getAgent(agentId);
      for (const e of [...set]) {
        const still = !!agent && agent.state === 'RUNNING' && agent.ownerId !== e.userId && this.#deps.store.webChatAllowed(agentId, e.userId);
        if (!still) { try { e.destroy(); } catch { /* */ } set.delete(e); n++; }
      }
      if (!set.size) this.#sockets.delete(agentId);
    }
    return n;
  }

  stop(): void {
    this.#stopped = true;
    if (this.#sweep) clearInterval(this.#sweep);
    this.#sweep = undefined;
    for (const id of this.#sockets.keys()) this.dropGuests(id);
    this.#sockets.clear();
  }

  #ensureSweep(): void {
    if (this.#sweep) return;
    this.#sweep = setInterval(() => {
      this.sweepNow();
      if (!this.#sockets.size && this.#sweep) { clearInterval(this.#sweep); this.#sweep = undefined; }
    }, 30_000);
    this.#sweep.unref?.();
  }
}

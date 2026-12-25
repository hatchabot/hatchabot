import type { Agent, Host } from '../../domain/types.js';
import { OpsPeerUnread } from '../../ops/opsServer.js';
import type { OpsJails, RuntimeProvider } from '../../providers/provider.js';
import type { Store } from '../../store/store.js';
import { coalescer } from '../../util/queues.js';

/**
 * Who may use the management agents' door by address: their own doormen,
 * nobody else (docs/ops-agent-design.md). Every legitimate connection
 * arrives from one of those containers, so an ordinary agent on this machine
 * is turned away before its key is looked at. A doorman that signs its
 * connections ("HBDM <key>", src/ops/opsServer.ts) is never asked here.
 *
 * Only a look decides (HB-1641). A look reads every manager's doormen at
 * once, each read bounded (`DOORMAN_READ_MS`). Nothing is known until the
 * first look after a start has ended; an address a look named is trusted for
 * `DOORMEN_FRESH_MS` from when that look started, then needs a fresh one,
 * which it starts (or shares) and waits for as long as that look's reads may
 * take (`DOORMEN_KNOWN_WAIT_MS`), so a doorman that knocks now and then is let
 * in on a slow Docker, not told to try again (HB-1980). An address no fresh
 * look named starts a look (at most one a second, `DOORMEN_LOOK_MS`; one under
 * way is shared) and waits for it at most that second. A look's age is the
 * longer of what two clocks say (`age`): the monotonic one, which a wall clock
 * set back or forward does not move, and the wall clock, which counts a
 * suspend that the monotonic one does not on Linux; a wall clock gone back past
 * a look leaves it stale (HB-1980). Every wait's deadline is set before its
 * work starts, and an answer that comes past it is not taken, though the timer
 * that ends the wait has not run (`by`). What cannot be decided —
 * no look ended in time, or a manager's doormen could not be read (its host
 * row, its runtime or the read failed or ran out of time) and nobody named
 * the address — is told to try again (`OpsPeerUnread`, which the door answers
 * 503), never let in. A manager whose machine was removed (no host row) has no
 * doorman. On Docker Desktop a loopback peer is a doorman once a look has
 * found one. A runtime with no network jail at all, where a manager may run
 * only when that is allowed (tests, `allowUnjailedOps`), has no doormen to
 * check, and lets anyone present a key; with no manager at all, nobody.
 */
export interface DoormenDeps {
  store: Pick<Store, 'listOpsAgents' | 'getHost'>;
  /** The runtime provider of a host (this machine, or a runner). Throws on an unknown host. */
  providerFor: (hostId: string) => RuntimeProvider;
  /** Is this loopback peer a doorman, by where the door is bound (Docker Desktop)? */
  loopbackDoorman: (ip: string) => boolean;
  /** May a runtime with no network jail host the manager (tests, `allowUnjailedOps`)? */
  unjailedOk: () => boolean;
  log: { warn: (detail: Record<string, unknown>, msg: string) => void };
}

/** An address a look named is trusted this long from when that look started; then it needs a fresh look. */
export const DOORMEN_FRESH_MS = 15_000;
/** An address no fresh look named starts at most one look a second, and waits for a look at most this long. */
export const DOORMEN_LOOK_MS = 1_000;
/** One manager's doormen read, at most: a runtime that has not answered by then leaves that manager unread. */
export const DOORMAN_READ_MS = 5_000;
/**
 * An address the last look named, gone stale, waits this long for a fresh
 * look: past its reads' bound (with a second to spare), so the look has
 * always ended by then, whatever the runtimes did.
 */
export const DOORMEN_KNOWN_WAIT_MS = DOORMAN_READ_MS + DOORMEN_LOOK_MS;

/**
 * When something happened, by two clocks (HB-1980): the monotonic one
 * (`performance.now()`), which a wall clock set back or forward does not move,
 * and the wall clock, which counts the time the machine was suspended, as the
 * monotonic one does not on Linux.
 */
interface Stamp { mono: number; wall: number }
const stamp = (): Stamp => ({ mono: performance.now(), wall: Date.now() });
/**
 * How long ago `s` was: the longer of what the two clocks say, so neither a
 * suspend nor a wall clock set back makes it seem recent. A wall clock gone
 * back past it says nothing of its age, which then counts as forever.
 */
function age(s: Stamp): number {
  const wall = Date.now() - s.wall;
  return wall < 0 ? Infinity : Math.max(performance.now() - s.mono, wall);
}

/** What one look found. */
interface DoormenLook {
  /** When it started: an address it names was seen no earlier, however long its slowest read took (HB-1980). */
  at: Stamp;
  /** The addresses the managers' runtimes named. */
  ips: Set<string>;
  /** Some manager's doormen could not be read. */
  unread: boolean;
  /** Some manager runs on a runtime with a network jail, and some on one without. */
  jailed: boolean;
  unjailed: boolean;
}

/** One manager, as a look found it. */
type ManagerDoormen = { kind: 'gone' } | { kind: 'unread' } | { kind: 'unjailed' } | { kind: 'read'; ips: string[] };

/**
 * `p`'s value if it comes by `deadline` (a `performance.now()` time, taken
 * before the work `p` stands for started), else undefined. The timer that ends
 * the wait can run late (the event loop held up), so the deadline is looked at
 * again when the value comes, and one that comes past it is not taken
 * (HB-1980). The timer never holds the process.
 */
function by<T>(deadline: number, p: Promise<T>): Promise<T | undefined> {
  return new Promise<T | undefined>((resolve, reject) => {
    const timer = setTimeout(() => resolve(undefined), Math.max(0, deadline - performance.now()));
    timer.unref?.();
    p.then((v) => { clearTimeout(timer); resolve(performance.now() <= deadline ? v : undefined); }, (err: unknown) => { clearTimeout(timer); reject(err); });
  });
}

/** The door's peer check (`OpsHandlers.peerOk`): true, false, or a rejection with `OpsPeerUnread`. */
export function createDoormen(deps: DoormenDeps): (ip: string) => Promise<boolean> {
  const { store, providerFor, loopbackDoorman, unjailedOk, log } = deps;
  let last: DoormenLook | undefined;
  let lastStarted: Stamp | undefined;
  /** The doormen's read under way, which a look asked for meanwhile shares (key ''). */
  const doormenRefreshing = coalescer<DoormenLook>();

  const readManager = async (a: Agent): Promise<ManagerDoormen> => {
    const unread = (why: string, err: unknown): ManagerDoormen => {
      log.warn({ agentId: a.id, why, err: String(err) }, 'ops.doorman_lookup_failed');
      return { kind: 'unread' };
    };
    let host: Host | undefined;
    try { host = store.getHost(a.hostId); } catch (err) { return unread('host', err); }
    // Its machine was removed: it has no doorman to read.
    if (!host) return { kind: 'gone' };
    let jails: OpsJails | undefined;
    try { jails = providerFor(a.hostId).opsJails; } catch (err) { return unread('runtime', err); }
    if (!jails) return { kind: 'unjailed' };
    try {
      // Bounded from before it is asked: what the read does at once counts
      // against it (HB-1980). Called ON its jails: detaching the method loses
      // `this`, and every doorman looked unknown, so the agent lost its AI
      // (2026-09-19).
      const readBy = performance.now() + DOORMAN_READ_MS;
      const ips = await by(readBy, jails.doormanAddresses(a.id));
      return ips ? { kind: 'read', ips } : unread('time', `no answer in ${DOORMAN_READ_MS} ms`);
    } catch (err) { return unread('read', err); }
  };

  // Looks run one at a time, so the newest look's result is the one kept; a
  // read that answers after its look ended changes nothing.
  const refresh = (): Promise<DoormenLook> => doormenRefreshing.run('', async () => {
    const started = stamp();
    lastStarted = started;
    let look: DoormenLook;
    try {
      const managers = await Promise.all(store.listOpsAgents().map(readManager));
      look = {
        at: started,
        ips: new Set(managers.flatMap((m) => (m.kind === 'read' ? m.ips : []))),
        unread: managers.some((m) => m.kind === 'unread'),
        jailed: managers.some((m) => m.kind === 'read'),
        unjailed: managers.some((m) => m.kind === 'unjailed'),
      };
    } catch (err) {
      // The managers could not be listed: nothing is known.
      log.warn({ err: String(err) }, 'ops.doorman_refresh_failed');
      look = { at: started, ips: new Set(), unread: true, jailed: false, unjailed: false };
    }
    last = look;
    return look;
  });

  const fresh = (look: DoormenLook | undefined): look is DoormenLook => !!look && age(look.at) <= DOORMEN_FRESH_MS;
  /** Let in by this look: an address a runtime named; on Docker Desktop, a loopback peer once the look has found a doorman. */
  const named = (ip: string, look: DoormenLook): boolean => look.ips.has(ip) || (look.ips.size > 0 && loopbackDoorman(ip));

  return async (ip: string): Promise<boolean> => {
    if (!ip) return false;
    if (fresh(last) && named(ip, last)) return true;
    // Look again: a rebuild replaces the doorman, and it comes back with a new
    // address (refusing it cost a manager its AI for half a minute,
    // 2026-09-19). At most once a second for an address nobody named; a look
    // under way is shared, and waited for at most that second. The wait's
    // deadline is set now, before the look is asked for: what the look does
    // at once (the store's reads) counts against it (HB-1980).
    const asked = performance.now();
    let look = last;
    if (last && named(ip, last)) {
      // Named by the last look, now stale: a doorman that has not knocked for
      // a while. It waits for a fresh look as long as that look's reads may
      // take, so a slow Docker answers it rather than a 503 (HB-1980).
      look = await by(asked + DOORMEN_KNOWN_WAIT_MS, refresh());
    } else if (doormenRefreshing.has('') || !lastStarted || age(lastStarted) > DOORMEN_LOOK_MS) {
      look = await by(asked + DOORMEN_LOOK_MS, refresh());
    }
    if (!fresh(look)) throw new OpsPeerUnread('no look for the doormen has ended in time');
    if (named(ip, look)) return true;
    // It may be the doorman of a manager whose doormen could not be read.
    if (look.unread) throw new OpsPeerUnread('a manager’s doormen could not be read');
    return look.unjailed && !look.jailed && unjailedOk();
  };
}

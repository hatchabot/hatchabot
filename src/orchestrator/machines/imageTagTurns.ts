/**
 * The turns of a runtime image tag (design S91, stream B1; HB-1990): what
 * every writer of a tag on a Docker daemon takes, the keys it takes them by,
 * and the daemon map those keys are made from.
 *
 * Two locks, both keyed `<daemon> <canonical tag>`:
 *  - the build claim (`imageClaims`), held while a producer makes the tag's
 *    image (a base build, a derived or recipe build, Install image). It is
 *    taken try-once (`claimImage`: busy is `ImageBusy`, the 409
 *    `image_busy`), or waited for with the waiter's signal
 *    (`claimImageWhenFree`, a move's recipe build). It records what holds
 *    it, its stage name and its own time limit (`claimOn`). While a rebuild
 *    of a tag that exists holds it, a pin of that name is refused at once
 *    (`pinRefusal`, the owner's decision D1 of 2026-12-23).
 *  - the publish turn (`imageTurns`), held only while a tag, a pin or a
 *    pending follower is written: a few docker reads, one `docker tag`, one
 *    store transaction (tagPublish.ts). Waits are bounded
 *    (`IMAGE_TURN_WAIT_MS`) and end with the waiter's signal.
 *
 * One operation's keys are made first (`publishKeys`, `pinKeys`), each
 * row's daemon asked before any lock is taken, then put in one order and
 * taken once each: claims before turns, keys ascending (`sortedKeys`). Two
 * rows on one daemon (a runner row on this machine's daemon, a runner added
 * at two addresses) give one key, so an operation never waits for itself.
 * The order is the keys' own (`<daemon> <tag>`), not "this machine first":
 * which daemon is this machine's is known only once it has answered, and
 * an order that hung on it could differ between two operations.
 *
 * The locks and the daemon map are an install's (`imageTagsOf`, by its
 * Store): its machines service's stop closes them (every waiter and every
 * later take refused) and its start opens them; another install in the same
 * process (a test's peer move) has its own.
 *
 * The turn every image writer took before (`imageTagTurn`, imageRecipe.ts,
 * keyed by provider) stays until the writers move here (streams B2, B3).
 */
import { coalescer, keyedLock } from '../../util/queues.js';
import type { RuntimeProvider } from '../../providers/provider.js';

/**
 * How long a publish turn is waited for: an import pinned to an image waits
 * this long for the tag's turn (HB-1962), and so does every writer of the
 * publish turn (design S91). Refused at once, an import lost its upload and
 * was sent again from the start; held up longer than this, it is refused,
 * to be tried again once the writer before it is done.
 */
export const IMAGE_TURN_WAIT_MS = 60_000;

/** How long a row's Docker is asked which daemon it is, as rowsOnSameDaemon asks (hosts.ts). */
export const DAEMON_ASK_MS = 15_000;

// ---- names and keys ---------------------------------------------------------

/**
 * A tag as one spelling: with no tag it is its `:latest` (as `withTag`,
 * runtimeImages.ts, reads it), and Docker Hub's own prefixes (`docker.io/`,
 * `index.docker.io/`, and `library/` before a one-part name) are taken off,
 * as Docker takes them. Undefined for a digest (nothing is ever published
 * to one: it names one image for good) and for an empty name.
 */
export function canonicalTag(ref: string): string | undefined {
  const name = ref.trim();
  if (!name || name.includes('@')) return undefined;
  const tagged = /:[^:/]*$/.test(name) ? name : `${name}:latest`;
  const hub = tagged.replace(/^(?:index\.)?docker\.io\//, '');
  return hub.startsWith('library/') && !hub.slice('library/'.length).includes('/') ? hub.slice('library/'.length) : hub;
}

/**
 * One key of the tag locks: a daemon and a canonical tag. `daemon`: the
 * daemon's id (`docker info`), or `row:<host id>` for a row whose Docker has
 * never answered (a store-only pin; nothing can publish through it).
 * `hostId`: the row it was asked through (the first, when two rows share it).
 */
export interface TagKey { daemon: string; tag: string; hostId: string }

/** A key as the locks hold it. */
export const keyOf = (k: Pick<TagKey, 'daemon' | 'tag'>): string => `${k.daemon} ${k.tag}`;

/** The keys once each, in the order they are taken: ascending. Of two on one daemon and tag, the first given is kept. */
export function sortedKeys(keys: readonly TagKey[]): TagKey[] {
  const once = new Map<string, TagKey>();
  for (const k of keys) if (!once.has(keyOf(k))) once.set(keyOf(k), k);
  return [...once.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, k]) => k);
}

// ---- what the turns are asked -----------------------------------------------

/** Each row's daemon (daemonOf), asked before any turn: undefined for a row that never answered. */
export type DaemonMap = ReadonlyMap<string, string | undefined>;

/** A row and a tag an operation writes or pins (publishKeys, pinKeys). */
export interface KeyAsk { hostId: string; provider: Pick<RuntimeProvider, 'daemonId'>; tag: string }

/** What holds a tag's claim (claimOn). `refusesPins`: a rebuild of a tag that exists (D1). */
export interface ClaimInfo { what: string; hostId: string; tag: string; startedAt: string; until: number; stage?: string; refusesPins: boolean }

/** What a producer says as it takes a claim. `until`: its own limit, ms since the epoch. `rebuild`: it makes a tag that exists already. */
export interface ClaimAsk { what: string; until: number; stage?: string; rebuild: boolean }

/** What `inTurns` hands its work: whether a key's turn is one it holds, while it holds them (tagPublish.ts asks it). */
export interface HeldTurns {
  covers(key: Pick<TagKey, 'daemon' | 'tag'>): boolean;
  readonly held: boolean;
}

/** The waits of the publish turn: `waitMs` for all of them, from one deadline; `signal` ends them; `refused` says a bound passed. */
export interface TurnWait { waitMs?: number; signal?: AbortSignal; refused?: () => Error }

// ---- refusals ---------------------------------------------------------------

/** A publisher's row whose Docker has never answered: nothing may be published through a daemon whose turn cannot be named. */
export class DaemonUnreachable extends Error {
  constructor(readonly hostId: string) {
    super("Could not reach that machine's Docker to ask which daemon it is; nothing changed. Try again once it answers.");
  }
}

/** A pin whose image read answered, on a row whose Docker would not say which daemon it is (design S91, finding 6). */
export class PinTryAgain extends Error {
  constructor(readonly hostId: string) {
    super("That machine's Docker answered for the image but would not say which daemon it is; nothing changed. Try again.");
  }
}

/** What the image locks refuse every take with once the service stops (ImageTags.close). */
export class ImageTurnsStopped extends Error {
  constructor() { super('Hatchabot is stopping; nothing changed.'); }
}

/** What `imageTurns` refuses a waiter with at its bound: `inTurns`' `refused` says it in the caller's words. */
export class ImageTurnTooLate extends Error {
  constructor() { super("It waited too long for the image tag's turn; nothing changed. Try again once the change before it is done."); }
}

/**
 * A tag's build claim is held (the 409 `image_busy`): what holds it, since
 * when, and until when at the latest (its own limit, ms since the epoch).
 */
export class ImageBusy extends Error {
  readonly code = 'image_busy';
  constructor(readonly tag: string, readonly hostId: string, readonly what: string, readonly startedAt: string, readonly until: number, message?: string) {
    super(message ?? `${tag} is being made on that machine (${what}, since ${startedAt}); try again once that is done.`);
  }
}

/** `ask()`'s answer within `ms`; undefined when it fails, throws or is late. */
async function within<T>(ask: () => Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((done) => { timer = setTimeout(() => done(undefined), ms); });
  try {
    return await Promise.race([(async () => ask())().catch(() => undefined), late]);
  } finally { clearTimeout(timer); }
}

/** `work` handed a HeldTurns for `order`, true only while it runs. */
function heldFor<T>(order: readonly string[], work: (held: HeldTurns) => Promise<T>): () => Promise<T> {
  return async () => {
    let held = true;
    try { return await work({ covers: (k) => held && order.includes(keyOf(k)), get held() { return held; } }); }
    finally { held = false; }
  };
}

const inWords = (o: TurnWait) => (err: unknown): never => { throw err instanceof ImageTurnTooLate && o.refused ? o.refused() : err; };

// ---- one install's turns ----------------------------------------------------

/**
 * One install's claims, turns and daemon map (imageTagsOf): every writer of
 * an image tag of that install takes these, and none of another install's.
 */
export interface ImageTags {
  /**
   * A row's Docker daemon: asked now, within `askMs`; when it does not
   * answer, the id it answered last (`now: false`); undefined when it never
   * answered while this install ran.
   */
  daemonOf(hostId: string, provider: Pick<RuntimeProvider, 'daemonId'>, askMs?: number): Promise<{ id: string; now: boolean } | undefined>;
  /** The daemon of each of these rows, asked all at once (daemonOf). A row whose provider cannot be made (gone) is one that never answered. */
  resolveDaemons(hostIds: readonly string[], providerFor: (hostId: string) => Pick<RuntimeProvider, 'daemonId'>, askMs?: number): Promise<DaemonMap>;
  /**
   * The keys of a writer that publishes (a tag, a default): each row's
   * daemon asked now, or its last answer; a row that never answered refuses
   * (`DaemonUnreachable`). A digest names no key. Sorted, once each.
   */
  publishKeys(asks: readonly KeyAsk[], askMs?: number): Promise<TagKey[]>;
  /**
   * The keys of a pin. A row whose Docker never answered: refused when the
   * read of its image answered (`imageAnswered`: Docker is there, so try
   * again, `PinTryAgain`); else a store-only key, `row:<host id>`, that no
   * publication takes. A digest names no key. Sorted, once each.
   */
  pinKeys(asks: ReadonlyArray<KeyAsk & { imageAnswered: boolean }>, askMs?: number): Promise<TagKey[]>;
  /**
   * `work` holding `key`'s build claim, taken now or not at all: held, the
   * answer is `ImageBusy`, at once, and nothing waits. A lock-order check of
   * the tests holds it to the order of the other claims and turns.
   */
  claimImage<T>(key: TagKey, ask: ClaimAsk, work: () => Promise<T>): Promise<T>;
  /**
   * `work` holding `key`'s build claim once it is free: a move's recipe
   * build, which waits with the move's `signal`; `waitMs` bounds it (then
   * `ImageTurnTooLate`, or `refused()`).
   */
  claimImageWhenFree<T>(key: TagKey, ask: ClaimAsk, work: () => Promise<T>, o?: { signal?: AbortSignal; waitMs?: number; refused?: () => Error }): Promise<T>;
  /** The claim on `key` now, if one is held. */
  claimOn(key: Pick<TagKey, 'daemon' | 'tag'>): ClaimInfo | undefined;
  /**
   * A pin of `key`'s tag refused now (D1, the owner's decision of
   * 2026-12-23): while a rebuild of a tag that exists holds its claim. A
   * first build of a tag, and Install image, refuse no pin: their
   * publication judges the pinned agents by version.
   */
  pinRefusal(key: Pick<TagKey, 'daemon' | 'tag'>): ImageBusy | undefined;
  /**
   * `work` holding the publish turn of every key, taken once each, in order,
   * each waited for until one deadline (`waitMs`, IMAGE_TURN_WAIT_MS by
   * default) or the signal. Past the deadline it is refused (`refused()`, or
   * ImageTurnTooLate) and the turns it took are let go; no key is taken twice.
   */
  inTurns<T>(keys: readonly TagKey[], work: (held: HeldTurns) => Promise<T>, o?: TurnWait): Promise<T>;
  /**
   * `inTurns`, each turn tried once (design S91, finding 9: a class edit):
   * every key free now, `work` runs holding them all; one held, every turn
   * taken is let go, and it waits for that one alone, holding none, then
   * tries them all again, until one deadline or the signal. So a writer of
   * one of them is never held up by one waiting for another.
   */
  inTurnsTryOnce<T>(keys: readonly TagKey[], work: (held: HeldTurns) => Promise<T>, o?: TurnWait): Promise<T>;
  /** Whether `key`'s publish turn is held or waited for (tests, and the claim route's look). */
  turnBusy(key: Pick<TagKey, 'daemon' | 'tag'>): boolean;
  /** How many wait for `key`'s publish turn (tests: one refused at once never waited). */
  turnWaiting(key: Pick<TagKey, 'daemon' | 'tag'>): number;
  /** How many wait for `key`'s claim (tests). */
  claimWaiting(key: Pick<TagKey, 'daemon' | 'tag'>): number;
  /** The service's stop: every waiter of a claim or a turn refused, bounded or not, and every later take, until `open`. Turns held run to their end. */
  close(): void;
  /** The service's start: takes let in again after a `close` (a test's restart in one process). */
  open(): void;
}

/**
 * Each install's tag locks, by its Store (docs/architecture.md, "In-memory
 * state, sorted"): one Store per process in the service, so one set; two
 * installs in one test process (a peer move's) two, and one's stop never
 * refuses the other's writers.
 */
const tagLocksByInstall = new WeakMap<object, ImageTags>();

/**
 * The tag locks of the install whose Store is `install`: every writer of a
 * tag passes the Store it writes through, the same object, so they share
 * them. Made the first time they are asked for.
 */
export function imageTagsOf(install: object): ImageTags {
  let tags = tagLocksByInstall.get(install);
  if (!tags) {
    tags = makeImageTags();
    tagLocksByInstall.set(install, tags);
  }
  return tags;
}

/** One install's tag locks (imageTagsOf). */
function makeImageTags(): ImageTags {
  /**
   * Each host row's last daemon id answered (a cache). Asked again every
   * time (daemonOf): kept only for a row that does not answer now, as what
   * it answered last.
   */
  const daemonIds = new Map<string, string>();
  /** One producer per daemon and tag at a time. */
  const imageClaims = keyedLock({ name: 'imageClaims', refusal: () => new ImageTurnTooLate() });
  /**
   * What holds each claim held, by its key (claimOn): kept with the claim's
   * run (`about`) from the step it is taken, and gone as that run settles. A
   * coalescer, but nothing ever joins a run here: the claim lets one holder
   * per key in at a time, and each holder lets go of any run kept before it.
   */
  const claimRecords = coalescer<unknown, ClaimInfo>();
  /** Each daemon and tag's publish turn. */
  const imageTurns = keyedLock({ name: 'imageTurns', refusal: () => new ImageTurnTooLate() });

  const daemonOf: ImageTags['daemonOf'] = async (hostId, provider, askMs = DAEMON_ASK_MS) => {
    const id = await within(() => provider.daemonId(), askMs);
    if (typeof id === 'string' && id) {
      daemonIds.set(hostId, id);
      return { id, now: true };
    }
    const last = daemonIds.get(hostId);
    return last === undefined ? undefined : { id: last, now: false };
  };

  const claimFor = (key: TagKey, ask: ClaimAsk): ClaimInfo => ({
    what: ask.what, hostId: key.hostId, tag: key.tag, startedAt: new Date().toISOString(), until: ask.until,
    ...(ask.stage ? { stage: ask.stage } : {}), refusesPins: ask.rebuild,
  });
  /** `run`, the claim's, kept with `record` until it settles. */
  const recorded = <T>(k: string, record: ClaimInfo, run: () => Promise<T>): Promise<T> => {
    claimRecords.forget(k);
    return claimRecords.run(k, run, record) as Promise<T>;
  };
  const claimOn: ImageTags['claimOn'] = (key) => claimRecords.about(keyOf(key));
  const busyWith = (key: TagKey): ImageBusy => {
    const held = claimOn(key);
    return new ImageBusy(key.tag, held?.hostId ?? key.hostId, held?.what ?? 'another change', held?.startedAt ?? new Date().toISOString(), held?.until ?? Date.now());
  };

  return {
    daemonOf,

    async resolveDaemons(hostIds, providerFor, askMs = DAEMON_ASK_MS) {
      const ids = [...new Set(hostIds)];
      const answers = await Promise.all(ids.map(async (id) => {
        let provider: Pick<RuntimeProvider, 'daemonId'>;
        try { provider = providerFor(id); } catch { return [id, undefined] as const; }
        return [id, (await daemonOf(id, provider, askMs))?.id] as const;
      }));
      return new Map(answers);
    },

    async publishKeys(asks, askMs = DAEMON_ASK_MS) {
      const keys = await Promise.all(asks.map(async (a) => {
        const tag = canonicalTag(a.tag);
        if (!tag) return undefined;
        const daemon = await daemonOf(a.hostId, a.provider, askMs);
        if (!daemon) throw new DaemonUnreachable(a.hostId);
        return { daemon: daemon.id, tag, hostId: a.hostId };
      }));
      return sortedKeys(keys.filter((k): k is TagKey => !!k));
    },

    async pinKeys(asks, askMs = DAEMON_ASK_MS) {
      const keys = await Promise.all(asks.map(async (a) => {
        const tag = canonicalTag(a.tag);
        if (!tag) return undefined;
        const daemon = await daemonOf(a.hostId, a.provider, askMs);
        if (daemon) return { daemon: daemon.id, tag, hostId: a.hostId };
        if (a.imageAnswered) throw new PinTryAgain(a.hostId);
        return { daemon: `row:${a.hostId}`, tag, hostId: a.hostId };
      }));
      return sortedKeys(keys.filter((k): k is TagKey => !!k));
    },

    claimImage(key, ask, work) {
      const k = keyOf(key);
      // Looked at first: a take refused while the claims are closed takes nothing, and the holder's record stays its own.
      const free = !imageClaims.has(k);
      const run = imageClaims.tryRun(k, work);
      if (!run) {
        const busy = Promise.reject(busyWith(key));
        void busy.catch(() => {});
        return busy;
      }
      // Taken in this step, by this call: seen by a look in this tick too.
      return free && imageClaims.has(k) ? recorded(k, claimFor(key, ask), () => run) : run;
    },

    claimImageWhenFree(key, ask, work, o = {}) {
      const k = keyOf(key);
      return imageClaims.run(k, () => recorded(k, claimFor(key, ask), work), o.waitMs, o.signal)
        .catch((err: unknown) => { throw err instanceof ImageTurnTooLate && o.refused ? o.refused() : err; });
    },

    claimOn,

    pinRefusal(key) {
      const held = claimOn(key);
      if (!held?.refusesPins) return undefined;
      return new ImageBusy(key.tag, held.hostId, held.what, held.startedAt, held.until,
        `${key.tag} is being rebuilt on that machine (${held.what}, since ${held.startedAt}); pin it once that build has ended.`);
    },

    inTurns<T>(keys: readonly TagKey[], work: (held: HeldTurns) => Promise<T>, o: TurnWait = {}): Promise<T> {
      const order = sortedKeys(keys).map(keyOf);
      const deadline = performance.now() + (o.waitMs ?? IMAGE_TURN_WAIT_MS);
      const inner = heldFor(order, work);
      const step = (i: number): Promise<T> => (i === order.length ? inner()
        : imageTurns.run(order[i]!, () => step(i + 1), deadline - performance.now(), o.signal));
      return step(0).catch(inWords(o));
    },

    async inTurnsTryOnce<T>(keys: readonly TagKey[], work: (held: HeldTurns) => Promise<T>, o: TurnWait = {}): Promise<T> {
      const order = sortedKeys(keys).map(keyOf);
      const deadline = performance.now() + (o.waitMs ?? IMAGE_TURN_WAIT_MS);
      const inner = heldFor(order, work);
      for (let tries = 0; ; tries++) {
        if (o.signal?.aborted) throw o.signal.reason instanceof Error ? o.signal.reason : new ImageTurnTooLate();
        if (tries && performance.now() >= deadline) inWords(o)(new ImageTurnTooLate());
        let busy: string | undefined;
        const step = (i: number): Promise<{ value: T } | undefined> => {
          if (i === order.length) return inner().then((value) => ({ value }));
          const run = imageTurns.tryRun(order[i]!, () => step(i + 1));
          if (run) return run;
          busy = order[i];
          return Promise.resolve(undefined);
        };
        const got = await step(0);
        if (got) return got.value;
        // Every turn taken is let go by now; wait for the held one, holding none.
        await imageTurns.run(busy!, async () => undefined, deadline - performance.now(), o.signal).catch(inWords(o));
      }
    },

    turnBusy: (key) => imageTurns.has(keyOf(key)),
    turnWaiting: (key) => imageTurns.waiting(keyOf(key)),
    claimWaiting: (key) => imageClaims.waiting(keyOf(key)),

    close() {
      imageClaims.close(() => new ImageTurnsStopped());
      imageTurns.close(() => new ImageTurnsStopped());
    },

    open() {
      imageClaims.open();
      imageTurns.open();
    },
  };
}

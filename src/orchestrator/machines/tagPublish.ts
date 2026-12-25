/**
 * One way to publish a runtime image tag (design S91, stream B1; HB-1990).
 *
 * Every slow step (a build, a pull, a copy) writes only a private name, and
 * `publishTag` names the destination, inside the tag's publish turn
 * (imageTagTurns.ts) for a few docker reads, one `docker tag` and one store
 * transaction:
 *  1. the tag's id read: an id, or Docker's own "No such image"; a read that
 *     failed publishes nothing (`readTagId`);
 *  2. compared: `replace` only over the id read at admission
 *     (`expectBefore`, null when absent then), `if-absent` only over a
 *     positive absence;
 *  3. the followers asked (`followersOf`), on S89's rule, against the
 *     staged image's OpenClaw;
 *  4. the writer's live checks (`live`);
 *  5. `docker tag`, its exit checked; 6. the tag read again: it names the
 *     image made;
 *  7. the writer's store transaction (`record`).
 *
 * The follower rule (HB-2031) lives here, and runtimeImages.ts asks it for
 * `strandedFollowers`: `judgeFollower`, `unreadFollower`,
 * `UnknownFollowerVersion`. `followersOf` widens only who is asked: every
 * row on the publishing daemon, rows whose daemon is not known, agents an
 * import or a move is bringing (the `pending-image` hold), and a moving
 * agent on the machine it is leaving.
 */
import type { Agent } from '../../domain/types.js';
import type { RuntimeProvider } from '../../providers/provider.js';
import type { Store } from '../../store/store.js';
import { pastMemoryPort } from '../../openclaw/compatibility.js';
import { needsPortHeal } from '../../openclaw/configWriter.js';
import { SETUP_PURGED } from '../coordination/dockerHold.js';
import { canonicalTag, type DaemonMap, type HeldTurns, type TagKey } from './imageTagTurns.js';

// ---- the follower rule (HB-2031) --------------------------------------------

/**
 * A follower whose OpenClaw version could not be read, under an image that
 * would strand it if it is on 2026.8 or newer (HB-2031). `why`: its Docker
 * did not answer for it, or its container answered with no version it reads
 * (`unread`); or Docker says it has no container while its volume, its data,
 * is still there (`no-container`), so what it last ran is not known.
 * `hostId`: the row it was counted on, when the thrower knows it (followersOf
 * does), for words that name the machine it is on.
 */
export class UnknownFollowerVersion extends Error {
  constructor(readonly agent: string, readonly why: 'unread' | 'no-container', readonly hostId?: string) {
    super(why === 'unread' ? `Cannot verify the OpenClaw version of ${agent}.`
      : `Cannot verify the OpenClaw version of ${agent}: it has no container, and its data is still there. Retry it so that its container is made again (restore it first if it is archived), or delete it, then promote again.`);
  }
}

/** A follower nothing of which can be stranded, by the store alone: being deleted, or its first setup's purge marked (unreadFollower). */
const spared = (store: Pick<Store, 'agentHold'>, a: Agent): boolean => a.state === 'DELETING' || store.agentHold(a.id, SETUP_PURGED) !== undefined;

/**
 * A follower whose version did not read, asked once more (HB-2031): nothing,
 * when nothing of it can be stranded: being deleted, its first setup's purge
 * marked (`SETUP_PURGED`, as the Docker hold passes it, `liveForHold`), or no
 * container and no volume on its Docker (a Docker wiped or reinstalled), whose
 * Retry starts it afresh. `no-container`: Docker says its container is gone
 * and its volume is there. `unread`: anything else, Docker not answering
 * among it.
 */
async function unreadFollower(store: Pick<Store, 'agentHold'>, provider: RuntimeProvider, a: Agent, ref: string): Promise<'unread' | 'no-container' | undefined> {
  if (spared(store, a)) return undefined;
  const status = await provider.status(ref).catch(() => undefined);
  if (status?.phase !== 'absent') return 'unread';
  const volumes = await provider.volumesThere([ref]).catch(() => undefined);
  if (!volumes) return 'unread';
  return volumes.has(ref) ? 'no-container' : undefined;
}

/**
 * One follower, its container `ref` on `provider`, under an image of an
 * OpenClaw that `mustKnow` says is below 2026.8 or not: true when it runs
 * 2026.8 or newer (the image would strand it). A version that does not
 * compare is asked once more when `mustKnow` (unreadFollower), and throws
 * UnknownFollowerVersion unless nothing of it is left to strand.
 */
export async function judgeFollower(store: Pick<Store, 'agentHold'>, provider: RuntimeProvider, a: Agent, ref: string, mustKnow: boolean, hostId: string = a.hostId): Promise<boolean> {
  const running = await provider.info(ref).catch(() => ({} as { openclawVersion?: string }));
  const past = pastMemoryPort(running.openclawVersion);
  if (past) return true;
  if (past === undefined && mustKnow) {
    const why = await unreadFollower(store, provider, a, ref);
    if (why) throw new UnknownFollowerVersion(a.name, why, hostId);
  }
  return false;
}

// ---- the pending-image hold -------------------------------------------------

/**
 * An agent an import or a move is bringing onto `tag` on row `hostId`, made
 * before its container (agent hold `pending-image`): the operation that
 * wrote it (`opId`), the id judged then, and the OpenClaw version of its
 * data. It counts only while that operation, an `import` or a `move-host`,
 * is the agent's and has not ended (followersOf): one a clear missed does
 * nothing, under that agent's next import or move too.
 */
export interface PendingImage { opId: string; tag: string; hostId: string; imageId?: string; dataVersion?: string }

/** The hold's value, as JSON. */
export const pendingImageValue = (p: PendingImage): string => JSON.stringify({
  opId: p.opId, tag: p.tag, hostId: p.hostId, ...(p.imageId ? { imageId: p.imageId } : {}), ...(p.dataVersion ? { dataVersion: p.dataVersion } : {}),
});

/** A hold's value read back; undefined when it is not one (nothing is counted for it). */
export function pendingImageOf(raw: string): PendingImage | undefined {
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return undefined; }
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  if (typeof o.opId !== 'string' || !o.opId || typeof o.tag !== 'string' || !o.tag || typeof o.hostId !== 'string' || !o.hostId) return undefined;
  return {
    opId: o.opId, tag: o.tag, hostId: o.hostId,
    ...(typeof o.imageId === 'string' && o.imageId ? { imageId: o.imageId } : {}),
    ...(typeof o.dataVersion === 'string' && o.dataVersion ? { dataVersion: o.dataVersion } : {}),
  };
}

/** The operations whose agent's pending-image hold counts while they have not ended. */
const BRINGING = new Set(['import', 'move-host']);

// ---- followers --------------------------------------------------------------

/** Who `followersOf` asks, and of what. */
export interface FollowerScope {
  store: Pick<Store, 'listAllActiveAgents' | 'agentHold' | 'agentHolds' | 'activeOperationFor'>;
  /** The publishing row's provider: the same daemon, so the same container names. */
  provider: RuntimeProvider;
  /** The daemon and tag published. */
  key: Pick<TagKey, 'daemon' | 'tag'>;
  /** Every row's daemon, asked before the turn (resolveDaemons); a row not in it never answered. */
  daemons: DaemonMap;
  /** The default image name (HATCHABOT_IMAGE): what an agent with no pin runs on its row. */
  defaultBase: string;
  /** The OpenClaw of the image published (the staged image's label). */
  version: string | undefined;
}

/** Where an agent is counted: a row, the image it runs there, and its container there. */
interface Site { hostId: string; image: string | null | undefined; ref?: string }

/** A move under way's side it is leaving: the source row, the image it ran there, its container there. */
function leaving(a: Agent, params: Record<string, unknown>): Site | undefined {
  const from = params.from;
  if (typeof from !== 'string' || !from) return undefined;
  const dropped = typeof params.droppedImage === 'string' && params.droppedImage ? params.droppedImage : undefined;
  const oldRef = typeof params.oldRef === 'string' && params.oldRef ? params.oldRef : a.runtimeRef;
  return { hostId: from, image: dropped ?? a.image, ref: oldRef };
}

/**
 * The agents the publication of `key` would strand, on S89's rule
 * (strandedFollowers): only an image below 2026.8 can, and a follower whose
 * version does not read is not taken as safe under it (UnknownFollowerVersion,
 * in S89's words). Asked, on every row of the publishing daemon:
 *  - an agent with a container that runs the tag: pinned to it, or unpinned
 *    while the default name is it (judged by its container, through
 *    `provider`);
 *  - a moving agent on the row it is leaving, while the move has not ended:
 *    the image it ran there (its dropped pin, or its pin), its stopped
 *    container there;
 *  - an agent an import or a move is bringing (`pending-image`), while the
 *    operation that wrote it has not ended: judged by the OpenClaw of its
 *    data, on this daemon's rows and on rows whose daemon is not known.
 * An agent with a container on a row whose daemon is not known, that would
 * run the tag, is one whose version is unknown: by S89's rule it refuses
 * only an image below 2026.8, and not when the store alone spares it (being
 * deleted, its first setup's purge marked).
 */
export async function followersOf(s: FollowerScope): Promise<string[]> {
  return [...new Set((await followerSitesOf(s)).map((f) => f.name))];
}

/** A follower `followerSitesOf` counts: its name, and the row it was counted on (its own, the one a move leaves, or the one an import or a move brings it onto). */
export interface FollowerSite { name: string; hostId: string }

/** `followersOf`'s agents, each once, with the row it was counted on: for words that name each one's machine. */
export async function followerSitesOf(s: FollowerScope): Promise<FollowerSite[]> {
  const { store, provider, key, daemons, defaultBase, version } = s;
  if (!version || needsPortHeal(version)) return [];
  const mustKnow = pastMemoryPort(version) === false;
  const runsIt = (image: string | null | undefined) => canonicalTag(image || defaultBase) === key.tag;
  /** 'here': this daemon; 'unknown': a row that never answered; 'other': another daemon. */
  const where = (hostId: string): 'here' | 'unknown' | 'other' => {
    const d = daemons.get(hostId);
    return d === undefined ? 'unknown' : d === key.daemon ? 'here' : 'other';
  };
  // By agent: its first row counted.
  const stuck = new Map<string, FollowerSite>();
  const agents = store.listAllActiveAgents();
  for (const a of agents) {
    const sites: Site[] = [{ hostId: a.hostId, image: a.image, ref: a.runtimeRef }];
    const op = store.activeOperationFor(a.id);
    if (op?.kind === 'move-host') {
      const from = leaving(a, op.params);
      if (from && (from.hostId !== a.hostId || canonicalTag(from.image || defaultBase) !== canonicalTag(a.image || defaultBase))) sites.push(from);
    }
    for (const site of sites) {
      if (!site.ref || !runsIt(site.image)) continue;
      const at = where(site.hostId);
      if (at === 'other') continue;
      if (at === 'unknown') {
        // Its Docker not asked: S89's store-only exemptions still spare it.
        if (mustKnow && !spared(store, a)) throw new UnknownFollowerVersion(a.name, 'unread', site.hostId);
        continue;
      }
      if (await judgeFollower(store, provider, a, site.ref, mustKnow, site.hostId) && !stuck.has(a.id)) stuck.set(a.id, { name: a.name, hostId: site.hostId });
    }
  }
  const byId = new Map(agents.map((a) => [a.id, a] as const));
  for (const { agentId, value } of store.agentHolds('pending-image')) {
    const a = byId.get(agentId);
    const p = pendingImageOf(value);
    if (!a || !p || !runsIt(p.tag)) continue;
    const op = store.activeOperationFor(agentId);
    if (!op || op.id !== p.opId || !BRINGING.has(op.kind)) continue;
    if (where(p.hostId) === 'other') continue;
    // Judged by its data, which it carries, wherever its row's daemon is this one or not known.
    const past = pastMemoryPort(p.dataVersion);
    if (past) { if (!stuck.has(a.id)) stuck.set(a.id, { name: a.name, hostId: p.hostId }); }
    else if (past === undefined && mustKnow) throw new UnknownFollowerVersion(a.name, 'unread', p.hostId);
  }
  return [...stuck.values()];
}

// ---- reading a tag ----------------------------------------------------------

/** What a tag names now: an image id, or nothing, as Docker itself said. */
export type TagRead = { id: string } | { absent: true };

/** Docker did not say what a tag names: no answer is not "absent". */
export class TagUnread extends Error {
  constructor(readonly tag: string, cause?: unknown) {
    super(`Docker on that machine did not say what ${tag} names now; nothing changed.`, { cause });
  }
}

/** Docker's own answer for a name it does not have. */
const NO_SUCH_IMAGE = /No such image/i;

/**
 * What `tag` names on `provider`'s daemon now: its id, or `absent` only on
 * Docker's own "No such image". Anything else throws TagUnread: a failed
 * inspect, a machine with no image builds, an answer that does not read.
 */
export async function readTagId(provider: Pick<RuntimeProvider, 'images'>, tag: string): Promise<TagRead> {
  const images = provider.images;
  if (!images) throw new TagUnread(tag);
  try {
    const facts = await images.inspectImage(tag);
    return { id: facts.id };
  } catch (err) {
    const e = err as { message?: unknown; userMessage?: unknown };
    if (NO_SUCH_IMAGE.test(String(e?.message ?? '')) || NO_SUCH_IMAGE.test(String(e?.userMessage ?? ''))) return { absent: true };
    throw new TagUnread(tag, err);
  }
}

/** Two ids of one image, the `sha256:` prefix written or not. */
export const sameImageId = (a: string, b: string): boolean => a.replace(/^sha256:/, '') === b.replace(/^sha256:/, '');

// ---- publishing -------------------------------------------------------------

/** Why a publication wrote nothing (PublishRefused). */
export type PublishRefusal = 'not-held' | 'unread' | 'moved' | 'present' | 'stranded' | 'not-tagged' | 'not-confirmed' | 'not-recorded';

/**
 * A publication that wrote no tag (or, for `not-confirmed`, could not
 * confirm the one it wrote; for `not-recorded`, wrote it and read it back,
 * and its store transaction failed). The writer says it in its own words.
 */
export class PublishRefused extends Error {
  /** For `stranded`: each agent with the row it was counted on (followerSitesOf). */
  readonly sites: FollowerSite[];
  constructor(readonly why: PublishRefusal, message: string, readonly agents: string[] = [], options?: { cause?: unknown; sites?: FollowerSite[] }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.sites = options?.sites ?? [];
  }
}

/** What a publication is asked (publishTag). */
export type Publish = {
  /** The turns held (inTurns' answer): `key` must be among them. */
  held: HeldTurns;
  /** The daemon and tag published. */
  key: TagKey;
  /** The publishing row's provider. */
  provider: Pick<RuntimeProvider, 'images' | 'tagImage'> & Partial<RuntimeProvider>;
  /** The tag as written (the words say it so); its canonical spelling is `key.tag`, which Docker is asked by. */
  tag: string;
  /** The image published, by its full id (the staged image, never a name). */
  from: string;
  /** Who is asked, and the staged image's OpenClaw (followersOf); none: nobody (no agent can run what this writes). */
  followers?: Omit<FollowerScope, 'provider' | 'key'>;
  /** The writer's live checks, made in the turn before the tag: a throw refuses, its error as it is. */
  live?: () => void | Promise<void>;
  /** The writer's store transaction, once the tag names the image: in `store.transact`. A throw is `not-recorded`, the tag written. */
  record?: { store: Pick<Store, 'transact'>; write: () => void };
} & ({ mode: 'replace'; expectBefore: string | null } | { mode: 'if-absent' });

/**
 * Publish `from` as `tag`, in the tag's publish turn (the module's comment
 * gives the steps). Refused (PublishRefused, UnknownFollowerVersion, or the
 * live check's own error): nothing was tagged and nothing recorded, but for
 * `not-confirmed`, which says the tag was written and did not read back as
 * the image, and `not-recorded`, which says the tag names the image and the
 * writer's store transaction failed (it rolled back: the store says what it
 * said before). An `if-absent` over the same image is done already: nothing
 * written, its record made.
 */
export async function publishTag(p: Publish): Promise<{ id: string }> {
  const { key, provider, tag, from } = p;
  if (canonicalTag(tag) !== key.tag || !p.held.covers(key)) {
    throw new PublishRefused('not-held', `${tag} is published only in its own publish turn; nothing changed.`);
  }
  // Docker reads every spelling of a name as its canonical one; asked by that one.
  const read = async (): Promise<TagRead> => {
    try { return await readTagId(provider, key.tag); }
    catch (err) { throw new PublishRefused('unread', (err as Error).message, [], { cause: err }); }
  };
  const before = await read();
  let already = false;
  if (p.mode === 'replace') {
    const was = 'id' in before ? before.id : null;
    const same = was === null || p.expectBefore === null ? was === p.expectBefore : sameImageId(was, p.expectBefore);
    if (!same) throw new PublishRefused('moved', `${tag} changed while this was made; nothing changed.`);
  } else if ('id' in before) {
    if (!sameImageId(before.id, from)) throw new PublishRefused('present', `${tag} names another image already; nothing changed.`);
    already = true;
  }
  if (p.followers) {
    const sites = await followerSitesOf({ ...p.followers, provider: provider as RuntimeProvider, key });
    const stuck = [...new Set(sites.map((f) => f.name))];
    if (stuck.length) {
      throw new PublishRefused('stranded', `${tag} would run OpenClaw ${p.followers.version}, which cannot read the data of agents already on 2026.8 or newer (${stuck.join(', ')}); nothing changed.`, stuck, { sites });
    }
  }
  await p.live?.();
  if (!already) {
    try { await provider.tagImage(from, key.tag); }
    catch (err) { throw new PublishRefused('not-tagged', `Docker could not name the image ${tag}; nothing changed.`, [], { cause: err }); }
    const after = await read().catch(() => undefined);
    if (!after || !('id' in after) || !sameImageId(after.id, from)) {
      throw new PublishRefused('not-confirmed', `Could not confirm that ${tag} names the image made; look at Runtime images before using it.`);
    }
  }
  if (p.record) {
    try { p.record.store.transact(p.record.write); }
    catch (err) {
      throw new PublishRefused('not-recorded', `${tag} names the image made now, but Hatchabot could not record it; look at Runtime images before using it.`, [], { cause: err });
    }
  }
  return { id: from };
}

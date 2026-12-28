import { factoryPhases, type FactoryStartup } from '../../util/startPhases.js';
import { buildRelease, isPublishedRelease, pastMemoryPort, versionBehind } from '../../openclaw/compatibility.js';
import { envSettings } from '../../config/envCatalog.js';
import { serviceEnvironment } from '../../config/liveSettings.js';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DERIVED_HERE, INTERRUPTED_REBUILD, type Agent, type DerivedImage, type Host } from '../../domain/types.js';
import { needsPortHeal } from '../../openclaw/configWriter.js';
import { fetchOpenclawDistTags, type OpenclawDistTags } from '../../openclaw/npmVersion.js';
import { quoteOutput } from '../../ops/notify.js';
import { beginOperation, currentBootId, handleFor, type OperationRecorder, type Operation, type OpHandle } from '../coordination/operations.js';
import { heldFor } from '../coordination/busy.js';
import type { EmbedEngine, ImagesInUse, ImageTagInfo, RuntimeInfo, RuntimeProvider } from '../../providers/provider.js';
import type { Store } from '../../store/store.js';
import { type BuildLog, type BuildResult, appendBuildLogLine, baseProblem, buildDerivedImage, buildLogPath, checkTag, INSTALL_STAGE, openBuildLog, readLogTail, removeBuildLogs } from './derivedImage.js';
import { descendants } from '../../util/processTree.js';
import { chainId, isDerived, parseBuildInputs, sameSet, standsFor } from './buildInputs.js';
import { buildFailureReason, needsSharedEmbedder } from './buildFailure.js';
import { APT_PACKAGE_NAME, imageTagTurn } from './imageRecipe.js';
import { judgeFollower, UnknownFollowerVersion } from './tagPublish.js';
export { UnknownFollowerVersion } from './tagPublish.js';
import { imageRepository } from '../../domain/imageRepository.js';
import { cachedReads, coalescer, underWay } from '../../util/queues.js';
import { currentShutdown } from '../../util/appShutdown.js';
import { waitWithBackoff } from '../../util/backoffWait.js';

/** One thing that stops a runtime image tag being deleted (imageBlockers). */
export type ImageBlocker = { kind: 'pin' | 'class' | 'derived' | 'container'; name: string; label: string; fix: string; mine: boolean; agentId?: string };

/**
 * The machine of a derived image's own build, as the page says it (GET
 * /v1/images, HB-1572): this machine; a runner, by its name; a runner since
 * removed; or not known (a record from before v2.211.0, or one an older
 * release wrote since), with whether its tag is on this machine when Docker
 * answered.
 */
export type DerivedMachine = { here: true } | { name: string } | { removed: true } | { unknown: true; onThisMachine?: boolean };

/** A derived image as GET /v1/images lists it (listDerived). */
export type ListedDerived = Omit<DerivedImage, 'buildId' | 'machine'> & {
  machine: DerivedMachine;
  /** How many agents pin it, anywhere: the page gates Delete on it. */
  pinnedBy: number;
  /** A Rebuild here of a record built elsewhere is running: it becomes this machine's only if that build succeeds. */
  rebuildingHere?: true;
};

/** The base image build: one at a time, on this machine. */
export type BaseBuild = { running: boolean; version?: string; candidate: boolean; startedAt?: string; ok?: boolean; error?: string };

/** A default base build's end (startBaseBuild): the tag it writes, the `latest` it moves, its OpenClaw, on which machine. */
export type MakeDefault = { hostId: string; tag: string; latest: string; version: string; engine?: EmbedEngine };

/** What a base build is asked for (the script's settings). */
export type BaseBuildOpts = {
  version?: string; candidate: boolean; logPath: string; packages?: string; engine?: EmbedEngine;
  /** Told the script's pid (the leader of its process group) once it has started: the record keeps it (HB-1507). */
  started?: (pid: number) => void;
};

/** How long a base build that has ended waits for its log to be written before the log is let go, as a derived build waits (HB-1290). */
export const BASE_LOG_GRACE_MS = 10_000;

/**
 * This machine's tags, as GET /v1/images reads them to say whether a record
 * whose machine is not known is on this machine (listDerived, HB-1572 review
 * 1): kept this long, or until a derived build here ends or a record is
 * forgotten, and waited for at most LOCAL_TAGS_WAIT_MS, so the list never
 * waits on a Docker that hangs. Main read the list from the store alone.
 */
export const LOCAL_TAGS_KEEP_MS = 5 * 60_000;
export const LOCAL_TAGS_WAIT_MS = 3_000;

/**
 * Runtime images on this machine (HB-0808): the base image built for an
 * OpenClaw version, the derived images (the base plus the owner's
 * Dockerfile lines), and what stops a tag being deleted. Every route that
 * reaches this is the machine owner's: a build runs a script or a
 * Dockerfile on this box.
 *
 * Its state, sorted (HB-0809):
 *  - `buildingImages`: the derived images building in this process (a lock,
 *    an `underWay`; the store's BUILDING status is the signal across
 *    requests, and a build a restart cut off is marked failed as this is
 *    built);
 *  - the base build (`baseBuild`, a plain variable), the npm dist-tags read
 *    within the hour (`distTagsCache`) and the read under way that every
 *    viewer meanwhile shares (`distTagsRead`, a `coalescer`), and the base build under way
 *    (`baseHalt`: its ceiling timer and its process group), which `stop()`
 *    ends;
 *  - the derived builds under way (`derivedHalt`: the stop of every one
 *    started since the last `stop()`), which `stop()` ends too.
 *
 * Nothing here knows about HTTP: a route checks who is asking, asks this,
 * and words the answer.
 */
export interface RuntimeImages {
  resumeBaseBuild(op: Operation): Promise<void>;
  /** The fleet's default image (HATCHABOT_IMAGE, or hatchabot-runtime:latest), its repository, and where build logs are kept. */
  readonly defaultBase: string;
  readonly runtimeRepo: string;
  readonly dataDir: string;
  /** Is a derived image of this name building in this process? */
  isBuilding(name: string): boolean;
  localImageTurn(tag: string): ReturnType<typeof imageTagTurn>;
  /** Build a derived image from its row, in the background; its owner is told how it ended. Nothing when one is building. */
  kickImageBuild(name: string): void;
  /**
   * A derived image's record written as the route checked it, marked
   * building (its base packages kept unless given), and its build started
   * (kickImageBuild) (HB-1621: the routes' write). A record that is not this
   * machine's own build (a runner's, or one whose machine is not known) is
   * built here and written only as that build succeeds: a failure or a
   * restart leaves it as it was (HB-1572, the owner's decision of
   * 2026-12-23). Its build id, either way.
   */
  buildDerived(rec: { name: string; tag: string; base: string; dockerfile: string; createdBy: string; basePackages?: string[] }, o?: { onWritten?: () => void }): string;
  readBuildPage(name: string, id: string, after: number): ReturnType<BuildLog['readPage']> | 'unopened' | undefined;
  /** A build of a record that writes it only as it succeeds (buildDerived): running, or how it failed; nothing once it built, or for any other. */
  pendingBuild(name: string): { id: string; status: 'BUILDING' | 'FAILED'; error: string | null } | undefined;
  /**
   * A record as its readers show it (the image lists, the Runtime images
   * annotation): while a build that writes it only as it succeeds runs, as
   * building what that build builds, as the start of a build here showed it
   * before (HB-1572 review). The record otherwise.
   */
  shownRecord(rec: DerivedImage): DerivedImage;
  /** A derived image Docker has removed: drop the record after removing its build logs, which were kept for ever (HB-1190; HB-1621: the route's). */
  forgetDerived(name: string): Promise<void>;
  /** Whether the temporary name a build of `tag` uses (checkTag) is one Hatchabot made: a derived record, or its build label. */
  ownsCheckTag(tag: string, localHostId: string): Promise<boolean>;
  /** Docker's view of which images are held, or null when it cannot be asked. */
  readImagesInUse(localHost: Host | undefined): Promise<ImagesInUse | null>;
  /** Why a built default build may not move `latest` now (an engine-free image with the shared service off, agents it would strand), or nothing (HB-1450 review). */
  defaultRefusal(d: MakeDefault): Promise<string | undefined>;
  /**
   * What a derived image is built on when it names no base: the fleet's
   * default; one pinned by digest, a tag here of that very image, `said`
   * naming it. A problem when there is none (HB-1353).
   */
  derivedBase(localHost: Host | undefined): Promise<{ base: string; said?: string } | { problem: string }>;
  /**
   * Everything that stops a tag being deleted, each with how to clear it.
   * `copy`: the tag is this machine's copy of a runner's derived image
   * (copyOf), which only this machine's agents run: only their pins hold it
   * back, not those of agents on the runner, which run the runner's own (HB-1572).
   */
  imageBlockers(tag: string, me: string, localHost: Host | undefined, inUse: ImagesInUse | null, removeCheck?: boolean, o?: { copy?: boolean }): ImageBlocker[];
  /**
   * The derived images as GET /v1/images lists them: each as its readers show
   * it (shownRecord), how many agents pin it, and the machine of its own
   * build shaped for the page (DerivedMachine). This machine's tags are read
   * only for a record whose machine is not known, once and kept
   * (LOCAL_TAGS_KEEP_MS), and waited for at most LOCAL_TAGS_WAIT_MS (HB-1572).
   */
  listDerived(): Promise<ListedDerived[]>;
  /**
   * The runner, by its name, whose own build a record is, when that is not
   * this machine: this machine's image of its tag is then a copy, which the
   * Runtime images list says so of and deletes as one. Nothing for this
   * machine's, a record whose machine is not known (or whose runner has gone),
   * or while a Rebuild here of it runs, which builds this machine's own (HB-1572).
   */
  copyOf(rec: DerivedImage): string | undefined;
  /** The derived record of a tag of this fleet's repository, by its name, and copyOf it (the tag Delete, HB-1572). */
  derivedOfTag(tag: string): { name: string; copyOf?: string } | undefined;
  /**
   * What Delete of a record says it leaves behind: a runner's image stays on
   * that runner, and so may one of a record whose machine is not known whose
   * tag this machine does not have (`inUse`, as the Delete read it); with how
   * to free its space (HB-1572). Nothing otherwise.
   */
  leftBehind(rec: DerivedImage, inUse: ImagesInUse | null): string | undefined;
  /** The base build: running, or how the last one ended. */
  baseBuildNow(): BaseBuild;
  /**
   * Start a base build in the background (the caller has checked none runs); `forOwner` is told how it ended.
   * `makeDefault`, for a build that is not a candidate: the tag it writes, the `latest` it moves (the
   * script's), and the OpenClaw it runs, on this machine (`hostId`). It is moved as the build ends only
   * if no agent that runs `latest` would be stranded then, and Promote's other check holds (HB-1187).
   * `tag`: the tag it writes, built and published in that tag's turn here (localImageTurn), taken in
   * this call's tick: the caller checks the turn is free and nothing pins the tag in the same tick, so
   * an import of the tag waits for the build or the build is refused (HB-1966).
   */
  startBaseBuild(o: { version?: string; candidate: boolean; packages?: string; engine?: EmbedEngine; forOwner: string; makeDefault?: MakeDefault; tag?: string }): void;
  /** OpenClaw's npm dist-tags, read at most once an hour. */
  distTags(): Promise<OpenclawDistTags>;
  /** At shutdown: end the base build and the derived builds under way, the base build's ceiling timer and everything they started. */
  stop(): void;
}

/** What the images need from the process they run in. Functions only, so a test hands them fakes. */
export interface RuntimeImagesDeps {
  factoryStartup?: FactoryStartup;
  store: Store;
  /** Who records a base build's operation (its row, and the journal its lines go to). */
  operations: OperationRecorder;
  /** The runtime provider of a host (this machine, or a runner). Throws on an unknown host. */
  providerFor: (hostId: string) => RuntimeProvider;
  /** The fleet's default image, as registerRoutes read it. */
  defaultBase: string;
  /** Where build logs are kept: beside the database. */
  dataDir: string;
  /** Tell an owner something on their Hatchabot agent's chat (ops/notify.ts). */
  notify: (ownerId: string, body: string) => Promise<void>;
  /** The log. */
  log: { info: (detail: Record<string, unknown>, msg: string) => void; error: (detail: Record<string, unknown>, msg: string) => void };
  /**
   * Whether this machine's shared memory search service is on, or an external
   * one is set: an engine-free image is made the default only then, as
   * Promote holds it. Unset, it is not asked.
   */
  sharedMemorySearchOn?: () => boolean;
  /** Test seams: the derived build, the base build and the npm read, and how long an ended base build waits for its log. */
  buildImage?: typeof buildDerivedImage;
  buildBase?: (opts: BaseBuildOpts) => Promise<{ ok: boolean; error?: string }>;
  openclawDistTags?: () => Promise<OpenclawDistTags>;
  baseLogGraceMs?: number;
}

/** The refusal when a tag is still needed: each blocker and how to clear it. */
export const blockedMessage = (tag: string, blockers: ImageBlocker[]) =>
  `${tag} is still in use. ${blockers.map((b) => `${b.name} (${b.label}): ${b.fix}`).join(' ')}`;

/**
 * The environment the base build script runs with: this process's, and what
 * the build asks for. `repo` is the repository it writes to (the script's
 * HATCHABOT_IMAGE_REPO): the app names the fleet's, RUNTIME_REPO, so one set
 * where the service runs cannot send a build where the image list, its
 * guards and the agents do not look (HB-1352).
 */
export const baseBuildEnv = (opts: { version?: string; packages?: string; engine?: EmbedEngine; candidate: boolean; repo?: string }): NodeJS.ProcessEnv => ({
  ...serviceEnvironment(),
  ...(opts.repo ? { HATCHABOT_IMAGE_REPO: opts.repo } : {}),
  ...(opts.version ? { OPENCLAW_VERSION: opts.version } : {}),
  ...(opts.packages ? { EXTRA_PACKAGES: opts.packages } : {}),
  ...(opts.engine ? { EMBED_ENGINE: opts.engine } : {}),
  NO_LATEST: opts.candidate ? '1' : '',
});

/** POSIX `cksum` of a text (CRC-32, polynomial 0x04C11DB7, its length folded in): the checksum the build script names tags with. */
export function posixCksum(text: string): number {
  let crc = 0;
  const step = (byte: number) => {
    crc ^= byte << 24;
    for (let i = 0; i < 8; i++) crc = crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1;
    crc >>>= 0;
  };
  const bytes = Buffer.from(text, 'utf8');
  for (const b of bytes) step(b);
  for (let n = bytes.length; n > 0; n = Math.floor(n / 256)) step(n & 0xff);
  return ~crc >>> 0;
}

/**
 * The tag (after the repository's colon) the base build script writes, named
 * as scripts/build-runtime-image.sh names it, from the environment it runs
 * with (baseBuildEnv): the OpenClaw version; with extra packages
 * `<version>-plus-<names>` (forty characters of them, then a checksum of the
 * whole list when longer, or when a name holds a `-` or a `+`, which is
 * written `p`, HB-1346); engine-free for a version that could bake one,
 * `<version>-lite`, and with packages `<version>-lite-plus-<names>` (the
 * build with its engine and the one without wrote one tag, HB-1120);
 * IMAGE_TAG when given; and another Node, plugin pins or
 * plugins for the release's own OpenClaw (`defaultVersion`, the Dockerfile's)
 * add `-custom-<checksum>`. Only the plain version tag was guarded against
 * replacing what its pinners run, and an extras or -lite rebuild replaced
 * theirs (HB-1074). test/scriptsBuildRuntimeImage.test.ts holds this to the
 * script's own dry run.
 */
export function baseBuildTag(env: NodeJS.ProcessEnv, defaultVersion: string | undefined): string | undefined {
  const version = buildRelease(env.OPENCLAW_VERSION, defaultVersion);
  if (!version) return undefined;
  const given = env.IMAGE_TAG || '';
  let tag = given || version;
  // As the script reads them: spaces, tabs and newlines part names, and the list is one line (HB-2020).
  const extras = (env.EXTRA_PACKAGES || '').split(/[ \t\n]+/).filter(Boolean).join(' ');
  let plus = '';
  if (extras && tag === version) {
    // A + is no character of a tag (g++): written p, as the script does.
    const names = extras.split(' ').join('-').replace(/\+/g, 'p');
    plus = `-plus-${names.slice(0, 40)}`;
    // A name with a character other than a-z, 0-9 and . (a - or a +):
    // "python3-pip" and "python3 pip" named one tag, and the second build
    // replaced the first's (HB-1346).
    if (names.length > 40 || /[^a-z0-9. ]/.test(extras)) plus = `${plus}-${posixCksum(extras)}`;
    tag = `${version}${plus}`;
  }
  const rule = needsSharedEmbedder(version) === true ? 'none' : 'baked';
  if ((env.EMBED_ENGINE || rule) === 'none' && rule === 'baked' && tag === `${version}${plus}`) tag = `${version}-lite${plus}`;
  const custom = ['LLAMA_CPP_PROVIDER_VERSION', 'NODE_IMAGE', 'CHANNEL_PLUGIN_VERSION', 'BAKED_PLUGINS', 'PLUGIN_INSTALL']
    .filter((v) => env[v]).map((v) => `${v}=${env[v]} `).join('');
  if (custom && !given && version === buildRelease(defaultVersion)) tag = `${tag}-custom-${posixCksum(custom)}`;
  return tag;
}

/**
 * The agents a machine's default would strand as an image of OpenClaw
 * `version`. Only a version BELOW 2026.8 can: it cannot read a volume already
 * migrated to 2026.8+. Upward is the normal path, and a 2026.7 volume is
 * healed on its rebuild (this was inverted, and refused promoting 2026.9.8
 * over agents still on 2026.7, 2026-10-07). Everyone on that machine who
 * follows the default is asked what they run: no pin, archived ones too,
 * as they keep their stopped container and volume and a restore runs them
 * on the default (2026-10-10). Promote's check (night review, 2026-09-28),
 * made wherever a machine's default changes: Promote, a base build made the
 * default (HB-1063), Install image on a runner (HB-1061). An unknown version
 * strands no one: there is nothing to judge it by. A follower's version is
 * judged as far as it compares (`2026.9` and `2026.9.8+abc` are past 2026.8).
 *
 * `requireKnown`: under an image whose version compares as below 2026.8, a
 * follower whose own version does not compare is not taken as safe (HB-2031):
 * Docker resolves an inspect that failed as no answer at all, a busy
 * daemon's timeout and a removed container alike. What publishes such an
 * image asks it: Promote, Install image on a runner and a default build made
 * the default as it ends. Such a follower is asked once more
 * (`unreadFollower`): one with nothing of it to strand is passed; any other
 * throws UnknownFollowerVersion, naming it. The rule for one follower is
 * tagPublish.ts's (`judgeFollower`), which a publication asks too
 * (`followersOf`, design S91).
 *
 * `onto`: the tag that moves, when it is not the default the unpinned agents
 * run. Those who run it are asked: pinned to it, or unpinned while the
 * default (`defaultBase`, HATCHABOT_IMAGE) is it. A pin of HATCHABOT_IMAGE to
 * a version tag left the agents pinned to that tag unasked (HB-1187).
 */
export async function strandedFollowers(store: Pick<Store, 'listAllActiveAgents' | 'agentHold'>, hostId: string, provider: RuntimeProvider, version: string | undefined, onto?: { tag: string; defaultBase: string; requireKnown?: boolean }): Promise<string[]> {
  if (!version || needsPortHeal(version)) return [];
  const mustKnow = !!onto?.requireKnown && pastMemoryPort(version) === false;
  const runsIt = (a: Agent) => (onto ? withTag(a.image || onto.defaultBase) === withTag(onto.tag) : !a.image);
  const stuck: string[] = [];
  for (const a of store.listAllActiveAgents()) {
    if (!runsIt(a) || a.hostId !== hostId || !a.runtimeRef) continue;
    if (await judgeFollower(store, provider, a, a.runtimeRef, mustKnow)) stuck.push(a.name);
  }
  return stuck;
}

/**
 * A Rebuild here of a derived image record that is not this machine's own
 * build (HB-1572): what it builds, kept in its build's entry and not in the
 * record, which it writes only as it succeeds; and how it ended.
 */
interface PendingBuild {
  name: string; tag: string; base: string; dockerfile: string; basePackages: string[]; createdBy: string;
  outcome?: { ok: boolean; error?: string };
  /** The record's build time as it began: a record built since (an import's build) is past its failure. */
  since: string | null;
  /** What the caller does once the record is written with this build (its timeline line). */
  onWritten?: () => void;
}

type PromotionStore = Pick<Store, 'listRunnerHostIds' | 'getHost' | 'listHosts' | 'listAllActiveAgents' | 'agentHold'>;
const listedId = (row?: ImageTagInfo) => row?.fullImageId ?? row?.imageId;
/** This machine's default as its listing has it, and the CPU it is built for. */
type DefaultHere = ImageTagInfo & { platform?: string };

/** The Hatchabot release an image was built for, as its label says; undefined for one built on a machine, or from before the label. */
const releaseOf = (t: ImageTagInfo): string | undefined => {
  const said = parseBuildInputs(t.buildInputs ?? '');
  return (said.ok && said.inputs.release) || undefined;
};

/**
 * Whether `theirs`, a runner's default on a Docker for `on`, is this
 * machine's image whatever its id there (HB-2130): each Docker gives an image
 * its own. One that keeps images another way has the same files, run the same
 * way; one on another CPU can only have the published image of the same
 * OpenClaw with this one's extra packages, which is what Install image puts
 * there. Releases build the same OpenClaw again, better (v2.208.0's agents
 * keep no Linux capability): when this one names the release it is of, theirs
 * names one no older.
 */
function sameThere(here: DefaultHere, theirs: ImageTagInfo, on: string | undefined): boolean {
  if (here.platform === on) return standsFor(theirs, { layers: chainId(here.layers), config: here.config }).ok;
  const release = releaseOf(here), its = releaseOf(theirs);
  return !!here.platform && !!here.openclawVersion && theirs.openclawVersion === here.openclawVersion
    && sameSet(theirs.extraPackages ?? [], here.extraPackages ?? [])
    && (!release || (!!its && !versionBehind(its, release)));
}

export function confirmedFollowers(agents: Agent[], localId: string | undefined, runners: { id: string; status: string }[]): Agent[] {
  const updated = new Set(runners.filter(r => r.status === 'current').map(r => r.id));
  if (localId) updated.add(localId);
  return agents.filter(a => !a.image && updated.has(a.hostId) && a.state !== 'ARCHIVED');
}

/** Promote only copies already present on the daemon. The install service exposes only its busy check here. */
export function createImagePromotion(store: PromotionStore, providerFor: RuntimeImagesDeps['providerFor'],
  configuredBase: string, installs: { underWay(hostId: string): boolean }, removing?: (id: string) => boolean) {
  const base = withTag(configuredBase);
  const runners = () => store.listRunnerHostIds().flatMap(id => {
    const host = store.getHost(id);
    return host?.settings.dockerHost ? [host] : [];
  });
  const busy = (id: string) => removing?.(id) ? 'being removed' : installs.underWay(id) ? 'installing' : undefined;

  async function runnerDefaults(here?: DefaultHere, promote?: RuntimeInfo) {
    const imageId = listedId(here);
    return Promise.all(runners().map(async host => {
      const row = { id: host.id, name: host.name };
      const status = busy(host.id);
      if (status) return { ...row, status };
      if (!here || !imageId) return { ...row, status: 'local image unknown' };
      try {
        const provider = providerFor(host.id);
        // A digest is in no listing, and names the one image wherever it is.
        const pinned = base.includes('@');
        const theirDefault = async (): Promise<ImageTagInfo | undefined> => pinned
          ? { tag: base, imageId: (await provider.currentImageInfo(base)).imageId ?? '' }
          : (await provider.listImageTags()).find(t => t.tag === base);
        const theirs = await theirDefault();
        const on = await provider.daemonPlatform();
        const runsThere = async (id: string) => {
          const image = await provider.currentImageInfo(id);
          return image.imageId === id && !!image.platform && image.platform === on;
        };
        const behind = { ...row, status: 'behind' };
        const theirId = listedId(theirs);
        if (theirs && theirId && (theirId === imageId || pinned || sameThere(here, theirs, on)) && await runsThere(theirId)) return { ...row, status: 'current' };
        if (!promote || !await runsThere(imageId)) return behind;
        const stuck = await strandedFollowers(store, host.id, provider, promote.openclawVersion, { tag: base, defaultBase: base, requireKnown: true });
        if (stuck.length) return { ...behind, reason: 'The older image cannot read agent data on this runner.' };
        const nowBusy = busy(host.id);
        if (nowBusy) return { ...row, status: nowBusy };
        await provider.tagImage(imageId, base);
        return { ...row, status: listedId(await theirDefault()) === imageId ? 'current' : 'behind' };
      } catch { return { ...row, status: 'unconfirmed' }; }
    }));
  }

  async function promote(tag: string, owner: string, sharedSearch: boolean) {
    const local = store.listHosts(owner).find(h => h.kind === 'local');
    if (!local) return { code: 400, error: 'No local host.' } as const;
    const provider = providerFor(local.id);
    const chosen = (await provider.listImageTags()).find(t => t.tag === tag);
    const id = listedId(chosen);
    if (!chosen || !id) return { code: 404, error: `${tag} is not built on this machine.` } as const;
    const target = await provider.currentImageInfo(id).catch(() => undefined);
    if (!target || target.imageId !== id || !buildRelease(target.openclawVersion) || !target.embedEngine ||
        !target.platform || target.platform !== await provider.daemonPlatform().catch(() => undefined)) {
      return { code: 409, error: `Cannot verify the platform or OpenClaw compatibility of ${tag}.` } as const;
    }
    if (target.embedEngine === 'none' && !sharedSearch) return { code: 409, error: `${tag} has no memory search engine of its own and the shared service is off, so no agent could be built on it. Turn the service on first (Settings → Hosts).` } as const;
    try {
      const stuck = await strandedFollowers(store, local.id, provider, target.openclawVersion, { tag: base, defaultBase: base, requireKnown: true });
      if (stuck.length) return { code: 409, error: `${tag} runs OpenClaw ${target.openclawVersion}, which cannot read the data of agents already on 2026.8 or newer (${someNames(stuck)}). Pin those agents to their current image first, or keep the newer default.` } as const;
    } catch (err) { return { code: 409, error: (err as Error).message } as const; }
    await provider.tagImage(id, base);
    if (listedId((await provider.listImageTags()).find(t => t.tag === base)) !== id) {
      return { code: 409, error: `Could not confirm that ${base} names the selected image.` } as const;
    }
    const results = await runnerDefaults({ ...chosen, platform: target.platform }, target);
    const followers = confirmedFollowers(store.listAllActiveAgents(), local.id, results);
    return { promoted: tag, now: base, runners: results, followers: followers.map(a => ({ id: a.id, name: a.name, mine: a.ownerId === owner })) };
  }
  return { promote, runnerDefaults };
}

/** An image named with no tag or digest is its :latest, as docker reads it. */
export const withTag = (ref: string): string => (/@|:[^:/]*$/.test(ref) ? ref : `${ref}:latest`);

/**
 * Whether moving `latest` moves the fleet default, the image the agents with
 * no pin run: not while HATCHABOT_IMAGE (`defaultBase`) names a version tag
 * or a digest, which is the owner's pin and stays (HB-1187, HB-1256).
 */
export const movesFleetDefault = (latest: string, defaultBase: string): boolean => withTag(defaultBase) === withTag(latest);

/**
 * Why Promote is refused, or null (HB-1256). Promote retags the fleet
 * default; while HATCHABOT_IMAGE names a version tag, that is the owner's
 * pin, and retagging it moved every agent on it onto another image at its
 * next rebuild. A digest cannot be retagged at all. The setting changes
 * first: to its repository's :latest, which the agents with no pin then run.
 */
export function promoteRefusal(defaultBase: string): string | null {
  const ref = withTag(defaultBase);
  if (!ref.includes('@') && ref.endsWith(':latest')) return null;
  const why = ref.includes('@') ? 'a digest cannot be retagged' : 'promoting would retag that pin, so every agent that runs it would move onto another image at its next rebuild';
  return `Promote is off while HATCHABOT_IMAGE pins the fleet default to ${defaultBase}: ${why}. To promote, set HATCHABOT_IMAGE in .env to ${imageRepository(defaultBase)}:latest (which the agents with no pin then run) and restart Hatchabot first.`;
}

/**
 * The repository a base build run by hand writes to, as the build script
 * names it (REPO): HATCHABOT_IMAGE_REPO, else HATCHABOT_IMAGE's (the CLI's
 * upgrade-image). The app's own builds write to the fleet's (RUNTIME_REPO,
 * baseBuildEnv's `repo`, HB-1352). A default build moves
 * its :latest, never HATCHABOT_IMAGE itself when that names another tag or a
 * digest: that is the owner's pin, which nothing moves (upgrade.sh, HB-1187).
 * `env` is the settings the CLI hands in; the service's own are never read.
 */
export const baseBuildRepo = (defaultBase: string, env: NodeJS.ProcessEnv): string => env.HATCHABOT_IMAGE_REPO || imageRepository(defaultBase);

/**
 * The process group a base build of a process before this one left running
 * (HB-1507), by the pid its record kept: still the leader of a group of its
 * own, running the build script, and started when the record says (within
 * five minutes: a pid given to another process since, after a reboot, is
 * not taken for it). Undefined when it is not, or the process table cannot
 * say. Under launchd a crash or a SIGKILL of the service left the build's
 * group running; under systemd the service's cgroup ends it with the service.
 */
export function leftRunningBuild(pid: unknown, at: unknown): number | undefined {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 1 || pid === process.pid || typeof at !== 'string') return undefined;
  const since = Date.parse(at);
  if (!Number.isFinite(since)) return undefined;
  const ps = ['/bin/ps', '/usr/bin/ps'].find((p) => existsSync(p));
  if (!ps) return undefined;
  let said: string;
  try { said = execFileSync(ps, ['-o', 'pgid=,etime=,args=', '-p', String(pid)], { env: serviceEnvironment(), encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return undefined; }
  const m = /^\s*(\d+)\s+(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)\s+(.*)$/.exec(said.split('\n')[0] ?? '');
  if (!m || Number(m[1]) !== pid || !/(?:^|[\s/])scripts\/build-runtime-image\.sh(?:\s|$)/.test(m[6]!)) return undefined;
  const ran = (((Number(m[2] ?? 0) * 24 + Number(m[3] ?? 0)) * 60 + Number(m[4])) * 60 + Number(m[5])) * 1000;
  return Math.abs(Date.now() - ran - since) <= 5 * 60_000 ? pid : undefined;
}

/** Names for a refusal: five at most, and how many more. */
export const someNames = (names: string[]) => `${names.slice(0, 5).join(', ')}${names.length > 5 ? ` and ${names.length - 5} more` : ''}`;

/**
 * apt names only, and few of them: this text becomes an `apt-get install`.
 * The name rule a recipe is held to (APT_PACKAGE_NAME): a "-" at the end is
 * apt's remove operator, and "curl-" built an image without curl that no
 * recipe could make again (HB-0972).
 */
export const cleanPackages = (raw: unknown): { ok: true; value?: string } | { ok: false; error: string } => {
  if (raw === undefined || raw === null || raw === '') return { ok: true };
  const list = (Array.isArray(raw) ? raw : String(raw).split(/[\s,]+/)).map((x) => String(x).trim().toLowerCase()).filter(Boolean);
  if (!list.length) return { ok: true };
  if (list.length > 8) return { ok: false, error: 'Eight extra packages at most — a base image is shared by every agent.' };
  const bad = list.find((p) => p.length > 64 || !APT_PACKAGE_NAME.test(p));
  if (bad) return { ok: false, error: `"${bad.slice(0, 40)}" is not a package name${/-$/.test(bad) ? ' (a "-" at the end tells apt to remove it)' : ''}.` };
  return { ok: true, value: list.join(' ') };
};

export const imageStartup = factoryPhases<{ store: Pick<Store, 'failInterruptedImageBuilds'>; claimBaseBuilds(): void }>([
  { name: 'image-service', needs: [], run() {} },
  // An interrupted derived build becomes available to rebuild or delete.
  { name: 'derived-image-recovery', needs: ['snapshots', 'image-service'], run({ store }) { store.failInterruptedImageBuilds(); } },
  { name: 'base-build-claims', needs: ['derived-image-recovery'], run(service) { service.claimBaseBuilds(); } },
]);

export function createRuntimeImages(deps: RuntimeImagesDeps): RuntimeImages {
  const service = createRuntimeImageService(deps);
  imageStartup.bind(deps.factoryStartup, { store: deps.store, claimBaseBuilds: service.claimBaseBuilds });
  return service.api;
}

function createRuntimeImageService(deps: RuntimeImagesDeps): { api: RuntimeImages; claimBaseBuilds(): void } {
  const { store, providerFor, notify, log } = deps;
  const DEFAULT_BASE = deps.defaultBase;
  const RUNTIME_REPO = imageRepository(DEFAULT_BASE);
  const buildDataDir = deps.dataDir;

  // In-process guard against two concurrent builds of the same name (the store's
  // BUILDING status is the cross-request signal; this stops a double-submit).
  const buildingImages = underWay();
  // `pending`: a build of a record not this machine's, kept here until it succeeds (buildDerived, HB-1572).
  const buildLogs = new Map<string, { id: string; log?: BuildLog; pending?: PendingBuild }>();
  // This machine's tags, for the words of a record whose machine is not known: one read shared and kept (LOCAL_TAGS_KEEP_MS).
  const localTagsRead = cachedReads<Set<string>>({ keepMs: LOCAL_TAGS_KEEP_MS, from: 'answer' });
  const localTagsNow = async (localId: string): Promise<Set<string> | undefined> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const given = new Promise<undefined>((resolve) => { timer = setTimeout(resolve, LOCAL_TAGS_WAIT_MS, undefined); });
    try {
      const read = localTagsRead.get(localId, async () => new Set((await providerFor(localId).listImageTags()).map((t) => t.tag)));
      return await Promise.race([read.catch(() => undefined), given]);
    } finally { clearTimeout(timer); }
  };
  const localImageTurn = (tag: string) => {
    const hostId = store.localHostId();
    return imageTagTurn(hostId ? providerFor(hostId) : undefined, tag, { here: true });
  };
  const settlingBuilds = underWay();
  let startedHere = false;
  let baseBuild: BaseBuild = { running: false, candidate: true };
  /**
   * A default base build a restart cut off (HB-1255): it builds as a
   * candidate and takes the default's tag only as it ends (madeDefault), so a
   * restart during the build, or between its end and the tag, left a
   * candidate and no word of it. Each is recorded on disk while it runs (an
   * operation, `base-build`), and one a process before this left running is
   * said now: on the Activity list, and as the last base build. Unless the
   * default's tag names its candidate already, as docker says: cut off after
   * the tag moved, it is the default (review of HB-1255).
   */
  async function resumeBaseBuild(op: Operation): Promise<void> {
    if (op.kind !== 'base-build' || (op.bootId === currentBootId() && op.step !== 'checking-tags')) return;
    const release = settlingBuilds.tryEnter(op.id);
    if (!release) return;
    try { await settleBaseBuild(op); } finally { release(); }
  }

  async function settleBaseBuild(op: Operation): Promise<void> {
    const h = handleFor(deps.operations, op.id);
    // Claim before consulting or stopping an outside process. A failed claim leaves
    // the old boot id for the operations pass to pick up again.
    store.transact(() => {
      h.start();
      h.step('checking-tags');
    }, 'immediate');
    const p = op.params ?? {};
    // Still running: the process before this one died without its stop (a
    // crash, a SIGKILL under launchd), and its build's group ran on, to end
    // unseen onto the tag and log the next build takes. Stopped now, as the
    // service's stop stops it, and said so (HB-1507).
    const left = leftRunningBuild(p.pid, p.pidAt);
    if (left) {
      for (const pid of descendants(left)) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone already */ } }
      try { process.kill(-left, 'SIGKILL'); } catch { /* gone already */ }
      log.info({ op: op.id, pid: left }, 'base build left running by the process before stopped');
    }
    const error = left ? stoppedWords(p) : cutOffWords(p);
    const cutOff: BaseBuild = { running: false, candidate: false, ...(typeof p.version === 'string' ? { version: p.version } : {}), startedAt: op.requestedAt, ok: false, error };
    if (!startedHere) baseBuild = cutOff;
    const made = left ? undefined : await movedBeforeCutOff(op.hostId, p);
    if (!made) h.fail(error);
    else {
      h.done(made);
      if (baseBuild === cutOff) baseBuild = { ...cutOff, ok: true, error: undefined };
    }
  }
  function claimBaseBuilds() {
    for (const op of store.operationsWithStatus(['queued', 'running', 'interrupted'])) {
      void resumeBaseBuild(op).catch(() => { /* an unclaimed row goes through operation recovery */ });
    }
  }
  /**
   * Stop the base build under way, its ceiling and its whole process group,
   * for stop(). Its own group outlived the service: launchd ends only a
   * job's group, Ctrl-C reaches only the foreground one, and the restarted
   * service, not knowing a build ran, could start another onto the same tag
   * and log (HB-0883).
   */
  let baseHalt: (() => void) | undefined;
  /**
   * The stop of every derived build under way, for stop(): docker leads a
   * process group of its own, so a service stop no longer ended it, and a
   * Rebuild after the restart ran beside the build left over, onto the same
   * tag (review of HB-1026). One for every build started since the last
   * stop(), which aborts it and makes the next: each build keeps the signal
   * it started with.
   */
  let derivedHalt = new AbortController();
  /** Default base build: the same script an operator runs by hand, output to a log file. */
  const buildBaseImage = (opts: BaseBuildOpts): Promise<{ ok: boolean; error?: string }> =>
    new Promise((resolve) => {
      let settled = false;
      const settle = (r: { ok: boolean; error?: string }) => { if (!settled) { settled = true; resolve(r); } };
      // The log is opened before the build starts, and an error on it fails
      // the build. A write stream with no 'error' listener ended the whole
      // process when the log could not be opened: a directory at its name, a
      // full or read-only disk (HB-0878). It is capped, and the one before kept (HB-1190).
      const out = openBuildLog(opts.logPath);
      let child: ReturnType<typeof spawn> | undefined;
      let running = false;
      let logError: string | undefined;
      /** The outcome by the script's exit code, once it has ended. */
      let byExitCode: (() => void) | undefined;
      let timedOut = false;
      let shutDown = false;
      /**
       * Stop the whole build: the script and everything it started. It leads
       * a process group of its own (spawned `detached`), and the group is
       * killed. Killed alone, the script left a hung docker or npm call
       * holding its output open: 'close' never came, and "a build is already
       * running" outlived the time limit (HB-0883).
       *
       * And every process below it, as the table has them just before: a
       * step that starts a session of its own (setsid) is in no group of the
       * build's, and outlived the group's kill (HB-1186). One that has also
       * left the tree (a daemon, its parent gone) is not found; under systemd
       * the service's cgroup still ends it with the service.
       */
      const stopAll = () => {
        if (!child) return;
        // Only while the script has not been reaped: its number is its own until then.
        const below = child.pid && child.exitCode === null && child.signalCode === null ? descendants(child.pid) : [];
        // Those below first, while the processes above them still stand: one
        // killed stays its parent's to reap, so its number cannot be given to
        // another process before the kills below it are done.
        for (const pid of below) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone already */ } }
        try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch { child.kill('SIGKILL'); }
      };
      out.on('error', (err) => {
        // Ended, and the log failed as it was flushed: the build's outcome is
        // still its exit code.
        if (byExitCode) return byExitCode();
        logError ??= `The build log ${opts.logPath} could not be written: ${err.message}`;
        // Not opened: no build was started. Started: stop it, and give the
        // outcome once it has stopped, so "a build is running" stays true
        // until none is.
        if (!running) return settle({ ok: false, error: logError });
        child?.stdout?.unpipe(out); child?.stderr?.unpipe(out);
        // Unpiped output is paused, and a paused pipe never reads its end:
        // after the script has exited (Node resumes its output once, then),
        // nothing would, and 'close', which gives the outcome, never came.
        // Read it and let it go.
        child?.stdout?.resume(); child?.stderr?.resume();
        stopAll();
      });
      out.once('open', () => {
        if (settled) return;
        let proc: ReturnType<typeof spawn>;
        try {
          proc = child = spawn('bash', ['scripts/build-runtime-image.sh'], {
            env: baseBuildEnv({ ...opts, repo: RUNTIME_REPO }),
            stdio: ['ignore', 'pipe', 'pipe'],
            // A process group of its own, so stopping the build stops all of it (stopAll).
            detached: true,
          });
        } catch (err) {
          // spawn throws some errors (E2BIG, ENOMEM) rather than emitting
          // them; in this listener a throw would end the process.
          out.end();
          return settle({ ok: false, error: (err as Error)?.message ?? String(err) });
        }
        running = true;
        if (proc.pid) opts.started?.(proc.pid);
        // Before the pipes: a child that could not start (EMFILE) has no
        // output streams, and emits its error.
        let ended = () => { running = false; };
        proc.on('error', (err) => { ended(); out.end(); settle({ ok: false, error: logError ?? err.message }); });
        proc.stdout?.pipe(out, { end: false }); proc.stderr?.pipe(out, { end: false });
        // A ceiling: a hung pull or npm call held "a build is already running"
        // until the service restarted (night review, 2026-09-28).
        const limitMs = envSettings.baseBuildTimeoutMs.read();
        const ceiling = setTimeout(() => { timedOut = true; stopAll(); }, limitMs);
        ceiling.unref();
        const halt = () => { clearTimeout(ceiling); shutDown = true; stopAll(); };
        baseHalt = halt;
        ended = () => { running = false; clearTimeout(ceiling); if (baseHalt === halt) baseHalt = undefined; };
        proc.on('close', (code) => {
          ended();
          if (logError) { out.destroy(); return settle({ ok: false, error: logError }); }
          let judged = false;
          byExitCode = () => {
            if (judged) return;
            judged = true;
            clearTimeout(grace);
            if (shutDown) return settle({ ok: false, error: 'The build was stopped as Hatchabot stopped.' });
            if (timedOut) return settle({ ok: false, error: `The build ran past its time limit${limitMs >= 60_000 ? ` of ${Math.round(limitMs / 60_000)} minutes` : ''} and was stopped.` });
            if (code === 0) return settle({ ok: true });
            // The log's end, read from there (HB-0884); no log: the code is all we have.
            // The read is given the log's while too: on a disk that hangs it
            // never ended, and nor did a failed build (review of HB-1290).
            const byCodeAlone = () => settle({ ok: false, error: buildFailureReason('', code) });
            const reading = setTimeout(byCodeAlone, deps.baseLogGraceMs ?? BASE_LOG_GRACE_MS);
            reading.unref();
            void readLogTail(opts.logPath, 200_000).then(
              (log) => { clearTimeout(reading); settle({ ok: false, error: buildFailureReason(log, code) }); },
              () => { clearTimeout(reading); byCodeAlone(); },
            );
          };
          // The log's end, given a while: one whose writes do not finish (a
          // disk that hangs) held "a build is already running" for good, as
          // the derived build's did before HB-1026 (HB-1290). Then it is let
          // go, and the outcome is the script's exit code.
          const grace = setTimeout(() => { out.destroy(); byExitCode?.(); }, deps.baseLogGraceMs ?? BASE_LOG_GRACE_MS);
          grace.unref();
          out.end(byExitCode);
        });
      });
    });

  const kickImageBuild = (name: string): void => {
    if (buildingImages.has(name)) return;
    const rec = store.getDerivedImage(name);
    if (!rec) return;
    const entry = buildLogs.get(name);
    // A record not this machine's own build: built from what its entry keeps,
    // and written only as that build succeeds, in one write that makes it
    // this machine's (HB-1572). A failure, or a stop, leaves it as it was.
    const pending = entry?.pending && !entry.pending.outcome ? entry.pending : undefined;
    const job = pending ?? rec;
    const ready = (): boolean => {
      if (!pending) return store.setDerivedImageStatus(name, 'READY', null, rec.buildId);
      if (pending.outcome?.ok) return true;
      const written = store.finishDerivedBuild(name, { base: pending.base, basePackages: pending.basePackages, dockerfile: pending.dockerfile, machine: DERIVED_HERE, buildId: entry!.id });
      pending.outcome = { ok: true }; // once the write is in: one the database refused is asked again (recorded)
      if (written) pending.onWritten?.();
      return written;
    };
    const failed = (error: string): boolean => {
      if (!pending) return store.setDerivedImageStatus(name, 'FAILED', error, rec.buildId);
      pending.outcome = { ok: false, error };
      // In the record's error alone, for the lists after a restart too: status, lines and machine stay (HB-1572).
      try { store.noteDerivedRebuild(name, error, pending.since); } catch { /* closing: its start's note stays */ }
      return true;
    };
    const unchanged = pending ? ' Nothing changed: the image is as it was.' : '';
    const built = buildingImages.enter(name);
    const { signal } = derivedHalt;
    /**
     * How it ended, in its record: asked again while the database refuses it.
     * A build is what fills a disk, and a record left BUILDING refuses its
     * Rebuild and its Delete until a restart (HB-0374). False: another
     * build's record, a deleted one, or a stop came first, and the start
     * after marks it failed.
     */
    const recorded = async (write: () => boolean): Promise<boolean> => {
      let written = false, refusal: unknown;
      await waitWithBackoff(currentShutdown(), () => {
        if (signal.aborted) return true;
        try { written = write(); return true; } catch (err) { refusal = err; return false; }
      }, { maxMs: 60_000, waiting: () => log.error({ err: refusal, name }, 'a derived image build ended and its record could not be written; trying again until it is') });
      return written;
    };
    const ended = async (res: BuildResult): Promise<void> => {
      // Stopped with the service: the database may be closing. The start
      // after marks it failed (failInterruptedImageBuilds), unless its
      // image took its tag before the stop: then it is READY, if the
      // database still takes it.
      if (signal.aborted) {
        if (res.ok) { try { ready(); } catch { /* closing: the start after marks it failed */ } }
        log.info({ name, ok: res.ok }, 'derived image build stopped with the service');
        return;
      }
      if (!(await recorded(() => (res.ok ? ready() : failed(res.error ?? 'unknown error'))))) return;
      log.info({ name, ok: res.ok }, 'derived image build finished');
      // Docker's output is quoted as such; Hatchabot's own reason (the
      // image would run as root, a time limit) is said as the reason.
      notify(job.createdBy, res.ok
        ? `The derived image "${name}" (${job.tag}) finished building. It can now be pinned to an agent.`
        : res.fromDocker
          ? `The derived image "${name}" FAILED to build. Its last output: "${quoteOutput(res.error)}"${unchanged}`
          : `The derived image "${name}" FAILED to build: ${quoteOutput(res.error, 400)}${unchanged}`);
    };
    const build = deps.buildImage ?? buildDerivedImage;
    void localImageTurn(job.tag).run(() => build({
      name, base: job.base, basePackages: job.basePackages, dockerfile: job.dockerfile, tag: job.tag, dataDir: buildDataDir, signal,
      onLogOpen: (log) => { if (entry) entry.log = log; },
      // READY as soon as its image has taken its tag, not once its log has
      // closed: a service stop in the log's grace (up to 10 seconds) left the
      // record BUILDING, and the start after marked a good image failed (HB-1292).
      onOutcome: (res) => { if (res.ok) { try { ready(); } catch { /* asked again below, or closing: the start after marks it failed */ } } },
    }))
      .then(ended, (err) => {
        log.error({ err, name }, 'derived image build threw');
        return ended({ ok: false, error: String(err?.message ?? err) });
      })
      // Its record says how it ended by now. Nothing here may throw: a rejection nobody handles ends the server (HB-0374).
      .catch((err) => log.error({ err, name }, 'derived image build: its owner could not be told how it ended'))
      .finally(() => { localTagsRead.clear(); built(); });
  };

  /** Docker's view of which images are held, or null when it cannot be asked. */
  const readImagesInUse = async (localHost: Host | undefined): Promise<ImagesInUse | null> => {
    try { return localHost ? await providerFor(localHost.id).imagesInUse() : null; } catch { return null; }
  };
  /**
   * The default as a derived image's base. One pinned by digest
   * (HATCHABOT_IMAGE=<repo>@sha256:…) is no tag, and a base is one: recipes,
   * moves, stand-ins and Change base look it up by its tag, so the create was
   * refused with "Base must be a <repo>:* tag." (HB-1353). A tag of the fleet's
   * repository here that names that very image, as docker says, stands for
   * it: a version's own name first (a promote moves `latest`), then by name,
   * `latest` last; never a derived image's.
   */
  const derivedBase: RuntimeImages['derivedBase'] = async (localHost) => {
    if (!/@sha256:[a-f0-9]{64}$/.test(DEFAULT_BASE)) return { base: DEFAULT_BASE };
    const refused = { problem: `The fleet's image is pinned by digest: give --base ${RUNTIME_REPO}:<version>.` };
    if (!localHost) return refused;
    const provider = providerFor(localHost.id);
    const [pinned, tags] = await Promise.all([provider.currentImageInfo(DEFAULT_BASE).catch(() => ({} as { imageId?: string })), provider.listImageTags().catch(() => undefined)]);
    const short = (id: string) => id.replace(/^sha256:/, '').slice(0, 12);
    if (!pinned.imageId || !tags) return refused;
    const rank = (tag: string) => { const name = tag.slice(RUNTIME_REPO.length + 1); return isPublishedRelease(name) ? 0 : name === 'latest' ? 2 : 1; };
    const same = tags
      .filter((t) => t.tag.startsWith(`${RUNTIME_REPO}:`) && !isDerived(t) && !baseProblem(t.tag, RUNTIME_REPO) && t.imageId && short(t.imageId) === short(pinned.imageId!))
      .sort((a, b) => rank(a.tag) - rank(b.tag) || (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0));
    const tag = same[0]?.tag;
    return tag ? { base: tag, said: `The fleet's image is pinned by digest: built on ${tag}, its tag on this machine.` } : refused;
  };

  /**
   * Everything that stops a tag being deleted, each with how to clear it. The
   * one list behind "Used by" and both deletes, so "nothing" means it deletes.
   * A container counts only on the image's last tag: with another tag on the
   * same image Docker removes the name and the container keeps running.
   */
  const imageBlockers = (tag: string, me: string, localHost: Host | undefined, inUse: ImagesInUse | null, removeCheck = true, o: { copy?: boolean } = {}): ImageBlocker[] => {
    const agents = store.listAllActiveAgents();
    const others = (mine: boolean) => (mine ? '' : ', another account');
    // A copy of a runner's derived image is run only by this machine's agents,
    // and by one coming here (HB-1572 review 1): a move to this machine keeps
    // its runner's host row until its container here is made (moveHost.ts),
    // so it counts from its image step (the move-image mark, then the move's
    // own before its operation is written, whatever its target) through its
    // operation to this machine, as followersOf (tagPublish.ts) counts it.
    const comingHere = (a: Agent): boolean => {
      if (!o.copy || !localHost || a.hostId === localHost.id) return false;
      const op = store.activeOperationFor(a.id);
      if (op) return op.kind === 'move-host' && op.params.to === localHost.id;
      const held = heldFor(a.id);
      return held === 'move-image' || held === 'move-host';
    };
    const pinsIt = (a: Agent) => a.image === tag && (!o.copy || !localHost || a.hostId === localHost.id || comingHere(a));
    const pins: ImageBlocker[] = agents.filter(pinsIt).map((a) => {
      const mine = a.ownerId === me;
      const archived = a.state === 'ARCHIVED';
      const runner = localHost && a.hostId !== localHost.id ? store.getHost(a.hostId)?.name ?? 'a runner' : null;
      if (comingHere(a)) {
        return { kind: 'pin', name: a.name, label: `pinned, moving here from ${runner}${others(mine)}`, fix: 'Wait for its move to end.', mine, agentId: a.id };
      }
      const fix = archived
        ? (mine ? 'Restore it and discard its trial, or delete it.' : 'Its owner can restore it and discard the trial, or delete it.')
        : (mine ? 'Discard its trial (✕).' : 'Its owner can move it to another image.');
      return { kind: 'pin', name: a.name, label: `${archived ? 'archived, pinned' : 'pinned'}${runner ? `, on ${runner}` : ''}${others(mine)}`, fix, mine, agentId: a.id };
    });
    const classes: ImageBlocker[] = store.listAllAgentClasses().filter((c) => c.image === tag).map((c) => {
      const mine = c.ownerId === me;
      return { kind: 'class', name: c.name, label: `class${others(mine)}`, fix: mine ? "Change the class's image." : "Its owner can change the class's image.", mine };
    });
    // A record built on this machine's image of that name: its own build is
    // this machine's. A runner's names a tag on the runner, and held back a
    // tag of its name here (HB-1572); one whose machine is not known, when
    // its own tag is here, or when Docker could not say.
    const builtHere = (d: { machine?: string | null; tag: string }) => d.machine === DERIVED_HERE
      || (!d.machine && (!inUse || inUse.tags.some((t) => t.tag === d.tag)));
    // A build here that writes its record only as it ends builds on its own
    // base: that holds back the tag too, while it runs (HB-1572 review).
    const building = new Set([...buildLogs.values()].filter((e) => e.pending && !e.pending.outcome && e.pending.base === tag).map((e) => e.pending!.name));
    const built: ImageBlocker[] = store.listDerivedImages().filter((d) => building.has(d.name) || (d.base === tag && builtHere(d))).map((d) =>
      ({ kind: 'derived', name: d.name, label: 'derived image built on it', fix: 'Rebuild it on another base, or delete it.', mine: true }));
    const check = removeCheck ? checkTag(tag) : undefined;
    // An interrupted replacement can leave the final and temporary names on different images.
    const lastNames = new Set(inUse?.tags.filter(t => t.tag === tag || t.tag === check).map(t => t.imageId));
    for (const other of inUse?.tags ?? []) {
      if (other.tag !== tag && other.tag !== check) lastNames.delete(other.imageId);
    }
    const held = inUse?.containers.filter(c => lastNames.has(c.imageId)) ?? [];
    const containerOf = (a: Agent) => (a.runtimeRef ? providerFor(a.hostId).containers?.containerName(a.runtimeRef) ?? a.runtimeRef : undefined);
    const containers: ImageBlocker[] = held.flatMap((c): ImageBlocker[] => {
      const a = localHost && agents.find((x) => x.hostId === localHost.id && containerOf(x) === c.name);
      if (a && pins.some((p) => p.agentId === a.id)) return []; // clearing the pin clears its container
      if (!a) {
        return [c.state === 'running'
          ? { kind: 'container', name: c.name, label: 'container with no agent, running', fix: 'Check what it is, then stop and remove it with docker.', mine: true }
          : { kind: 'container', name: c.name, label: 'leftover container', fix: `Remove it: docker rm ${c.name}`, mine: true }];
      }
      const mine = a.ownerId === me;
      const archived = a.state === 'ARCHIVED';
      const fix = archived
        ? (mine ? 'Restore and rebuild it, which moves it off this image, or delete it.' : 'Its owner can restore and rebuild it, or delete it.')
        : (mine ? 'Rebuild it, which moves it off this image.' : 'Its owner can rebuild it, which moves it off this image.');
      return [{ kind: 'container', name: a.name, label: `${archived ? 'archived, container on it' : 'container on it'}${others(mine)}`, fix, mine, agentId: a.id }];
    });
    return [...pins, ...classes, ...built, ...containers];
  };

  /**
   * Why a built default build may not move `latest` now, or nothing:
   * Promote's checks, asked as it ends (an engine-free image with the shared
   * memory service off, agents it would strand). Pins are not among them: the
   * build itself has made its tag name the new image (HB-1450 review). The
   * app's build asks it (madeDefault), and the CLI's, once built
   * (GET /v1/runtime/build/check?built=1).
   */
  const defaultRefusal = async (d: MakeDefault): Promise<string | undefined> => {
    const provider = providerFor(d.hostId);
    const kept = `It is kept as ${d.tag}`;
    // With HATCHABOT_IMAGE pinned, `latest` is not the default and Promote is
    // off (promoteRefusal): only a default build moves it (HB-1256).
    const moves = movesFleetDefault(d.latest, DEFAULT_BASE);
    const then = moves ? 'then promote it' : `then build it again to move ${d.latest}`;
    const built = await provider.currentImageInfo(d.tag).catch(() => ({} as { embedEngine?: string }));
    if ((d.engine === 'none' || built.embedEngine === 'none') && deps.sharedMemorySearchOn && !deps.sharedMemorySearchOn()) {
      return `it has no memory search engine of its own and the shared service is off, so no agent could be built on it. ${kept}: turn the service on (Settings → Hosts), ${then}.`;
    }
    let stuck: string[];
    try { stuck = await strandedFollowers(store, d.hostId, provider, d.version, { tag: d.latest, defaultBase: DEFAULT_BASE, requireKnown: true }); }
    catch (err) {
      // Unread is not "on 2026.7": the default stays where it is (HB-2031).
      if (!(err instanceof UnknownFollowerVersion)) throw err;
      const older = `OpenClaw ${d.version} cannot read the data of agents already on 2026.8 or newer`;
      return err.why === 'unread'
        ? `the OpenClaw version of ${err.agent} could not be read, and ${older}. ${kept}: check that ${err.agent}'s container answers, or pin it to ${moves ? 'its current image' : 'a version tag'}, ${then}.`
        : `${err.agent} has no container while its data is still there, so the OpenClaw it last ran is not known, and ${older}. ${kept}: Retry ${err.agent} so that its container is made again (restore it first if it is archived), or delete it, ${then}.`;
    }
    if (stuck.length) {
      return moves
        ? `OpenClaw ${d.version} cannot read the data of agents that reached 2026.8 or newer while it built (${someNames(stuck)}). ${kept}: pin those agents to their current image, ${then}.`
        : `OpenClaw ${d.version} cannot read the data of agents pinned to ${d.latest} that reached 2026.8 or newer while it built (${someNames(stuck)}). ${kept}: pin those agents to a version tag, ${then}.`;
    }
    return undefined;
  };

  /**
   * A default build's end: `latest` moved, as the script moved it, with
   * Promote's checks asked again now, not only as it began. An agent that
   * reached 2026.8 or newer during the build (up to 90 minutes) was stranded
   * by the default the script then moved (HB-1187). Why it was not moved, or
   * nothing.
   */
  const madeDefault = async (d: MakeDefault): Promise<string | undefined> => {
    const refused = await defaultRefusal(d);
    if (refused) return refused;
    const provider = providerFor(d.hostId);
    const kept = `It is kept as ${d.tag}`;
    try { await provider.tagImage(d.tag, d.latest); }
    catch (err) { return `docker could not tag it as ${d.latest} (${String((err as Error)?.message ?? err).slice(0, 200)}). ${kept}.`; }
    return undefined;
  };

  /** What a default build a restart cut off left (HB-1255): its candidate, if it got that far, and how to make it the default. */
  function cutOffWords(p: Record<string, unknown>): string {
    const tag = typeof p.tag === 'string' ? p.tag : 'its candidate';
    const latest = typeof p.latest === 'string' ? p.latest : `${RUNTIME_REPO}:latest`;
    const moves = movesFleetDefault(latest, DEFAULT_BASE);
    const then = moves ? 'then promote it' : `then build it again to move ${latest}`;
    return `${cutOffHead(p)}. If it got to its end, it is kept as ${tag} (Settings → Advanced → Runtime images): try it on an agent, ${then}. If it is not there, build it again.`;
  }
  /** A default build the process before left running, stopped at this start (HB-1507). */
  function stoppedWords(p: Record<string, unknown>): string {
    return `${cutOffHead(p)}. It was still running after the restart, and was stopped before its end: build it again.`;
  }
  function cutOffHead(p: Record<string, unknown>): string {
    const latest = typeof p.latest === 'string' ? p.latest : `${RUNTIME_REPO}:latest`;
    const moves = movesFleetDefault(latest, DEFAULT_BASE);
    return `The default base image build${typeof p.version === 'string' ? ` for OpenClaw ${p.version}` : ''} was cut off by a restart, so ${moves ? 'it was not made the fleet default' : `${latest} was not moved to it`}`;
  }

  /**
   * A cut-off default build whose tag had moved (review of HB-1255): the
   * default's tag and its candidate are one image, as docker says. Its
   * words, or undefined: they are not, or docker did not say within a
   * minute.
   */
  async function movedBeforeCutOff(hostId: string | null | undefined, p: Record<string, unknown>): Promise<string | undefined> {
    const { tag, latest } = p;
    if (!hostId || typeof tag !== 'string' || typeof latest !== 'string') return undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      const images = providerFor(hostId).images;
      if (!images) return undefined;
      const answered = Promise.all([images.inspectImage(tag), images.inspectImage(latest)]);
      const unanswered = new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error('docker did not answer')), 60_000); timer.unref(); });
      const [built, named] = await Promise.race([answered, unanswered]);
      if (!built.id || built.id !== named.id) return undefined;
    } catch { return undefined; } finally { clearTimeout(timer); }
    const moves = movesFleetDefault(latest, DEFAULT_BASE);
    return `The default base image build${typeof p.version === 'string' ? ` for OpenClaw ${p.version}` : ''} was cut off by a restart, but ${latest} names ${tag} now, ${moves ? 'so it is the fleet default' : 'as the build was to leave it'}.`;
  }

  /** The base build, started by POST /v1/runtime/build once its checks pass. */
  const startBaseBuild: RuntimeImages['startBaseBuild'] = ({ version, candidate, packages, engine, forOwner, makeDefault, tag }) => {
    const logPath = buildLogPath('_base', buildDataDir);
    mkdirSync(dirname(logPath), { recursive: true });
    startedHere = true;
    baseBuild = { running: true, version, candidate, startedAt: new Date().toISOString(), ok: undefined, error: undefined };
    const run = deps.buildBase ?? buildBaseImage;
    // Made the default here, as it ends (madeDefault), not by the script:
    // built as a candidate, which leaves the default alone.
    const promote = !candidate ? makeDefault : undefined;
    // What a build that is no candidate moves: the default's tag, whether this
    // makes it the default (promote) or the script does, its tag or OpenClaw
    // unknown here. With HATCHABOT_IMAGE pinned to another tag, the fleet
    // default is that pin, and stays: only what runs `latest` moves, and the
    // words say which tag that is (HB-1256).
    const latest = promote?.latest ?? `${RUNTIME_REPO}:latest`;
    const isDefault = !candidate && movesFleetDefault(latest, DEFAULT_BASE);
    // Promote is off under such a pin (promoteRefusal): a candidate is made the default by the setting.
    const pinned = promoteRefusal(DEFAULT_BASE);
    const what = `base image${candidate ? ' candidate' : isDefault ? ' default' : ''} for OpenClaw ${version ?? 'the newest version'}` +
      (packages ? ` with ${packages.split(' ').join(', ')}` : '') + (engine === 'none' ? ' without its own memory search engine' : '');
    // On disk until it has taken the default's tag or failed: what a restart
    // may not lose, said at the next start (HB-1255). Its end is written as
    // best it can be: the database may be closing.
    let op: OpHandle | undefined;
    if (promote) {
      try { op = beginOperation(deps.operations, 'base-build', null, { version: promote.version, tag: promote.tag, latest: promote.latest }, { hostId: promote.hostId, requestedBy: forOwner }); } catch { /* the build goes ahead unrecorded */ }
    }
    const record = (ended: (h: OpHandle) => void) => { try { if (op) ended(op); } catch { /* closing: the start after says it was cut off */ } };
    // The script builds a default as a candidate and says so as it ends ("candidate — :latest
    // untouched"); what was done with it then is said after that, as the log's last line (HB-1508).
    // Not waited on: the outcome is the build's however the log's disk is.
    const thenSaid = (line: string) => { void appendBuildLogLine(logPath, line).catch(() => {}); };
    // Its group's leader, on the record: a process that dies without its
    // stop leaves the group running under launchd, and the next start stops
    // it (HB-1507).
    const started = (pid: number) => record((h) => { store.updateOperation(h.id, { params: { ...h.get().params, pid, pidAt: new Date().toISOString() } }); });
    const building = () => run({ version, candidate: candidate || !!promote, logPath, packages, engine, started })
      .then(async (r) => {
        const notMade = r.ok && promote ? await madeDefault(promote) : undefined;
        if (notMade) {
          const notWhat = isDefault ? 'not made the default' : `${latest} was not moved to it`;
          record((h) => h.fail(`Built, but ${notWhat}: ${notMade}`));
          baseBuild = { ...baseBuild, running: false, ok: false, error: `Built, but ${notWhat}: ${notMade}` };
          notify(forOwner, `The ${what} finished building, but ${isDefault ? 'was ' : ''}${notWhat}: ${notMade}`);
          thenSaid(`Then Hatchabot ${isDefault ? 'did not make it the fleet default' : `did not move ${latest} to it`}: ${notMade}`);
          return;
        }
        if (r.ok && promote) {
          thenSaid(isDefault
            ? `Then Hatchabot made it the fleet default: ${latest} names ${promote.tag} now.`
            : `Then Hatchabot moved ${latest} to it: ${latest} names ${promote.tag} now. The fleet default stays ${DEFAULT_BASE}, as HATCHABOT_IMAGE pins it.`);
        }
        record((h) => (r.ok ? h.done(isDefault ? `Built ${promote!.tag}; it is the fleet default now.` : `Built ${promote!.tag}; ${latest} names it now.`) : h.fail(r.error ?? 'The build failed.')));
        baseBuild = { ...baseBuild, running: false, ok: r.ok, error: r.error };
        notify(forOwner, r.ok
          ? (!candidate
            ? (isDefault
              ? `The ${what} finished building and is now the fleet default. Nothing restarts by itself: agents on this machine without a pin move onto it when they are rebuilt; agents on runners keep their runner's image.`
              : `The ${what} finished building and is now ${latest}. The fleet default stays ${DEFAULT_BASE}, as HATCHABOT_IMAGE pins it: only agents pinned to ${latest} move onto it when they are rebuilt. To make it the fleet default, set HATCHABOT_IMAGE in .env to ${promote?.tag ?? 'its tag'} and restart Hatchabot.`)
            : pinned
              ? `The ${what} finished building. Nothing changes for any agent until it is tried on one. Promote is off while HATCHABOT_IMAGE pins the fleet default to ${DEFAULT_BASE}: to make it the default, set HATCHABOT_IMAGE in .env to its tag and restart Hatchabot.`
              : `The ${what} finished building. Nothing changes for any agent until it is tried on one and promoted.`)
          : `The ${what} FAILED to build. Its last output: "${quoteOutput(r.error)}"`);
      });
    // In its tag's turn, from the build to the default moved: an import that
    // pins the tag meanwhile waits for it, as it waits for a derived image's
    // build, and never pins the image this replaces (HB-1966).
    void (tag ? localImageTurn(tag).run(building) : building())
      .catch((err) => {
        record((h) => h.fail(String(err?.message ?? err)));
        baseBuild = { ...baseBuild, running: false, ok: false, error: String(err?.message ?? err) };
        notify(forOwner, `The ${what} FAILED to build. Its last output: "${quoteOutput(err)}"`);
      });
  };

  // ---- runtime image / OpenClaw version status ----------------------------
  // What OpenClaw version the shared runtime image is on, vs the latest stable
  // on npm (GET /v1/runtime). npm changes rarely and Settings may poll; cache for an hour.
  const getDistTags = deps.openclawDistTags ?? (() => fetchOpenclawDistTags());
  let distTagsCache: { at: number; tags: OpenclawDistTags } | undefined;
  // The read under way: every viewer asking meanwhile waits for it. Each
  // asked npm itself while the first read was out, after a start and every
  // hour (HB-0905). Fresh for an hour from its answer; an answer with no
  // `latest` (npm did not answer: fetchOpenclawDistTags gives {} for a
  // timeout or a refusal) for five minutes, so a blip at a start does not
  // hide "upgrade available" for the hour.
  const distTagsRead = coalescer<OpenclawDistTags>();
  const distTags = async (): Promise<OpenclawDistTags> => {
    const keep = distTagsCache?.tags.latest ? 3_600_000 : 5 * 60_000;
    if (distTagsCache && Date.now() - distTagsCache.at <= keep) return distTagsCache.tags;
    return distTagsRead.run('', async () => {
      const tags = await getDistTags();
      distTagsCache = { at: Date.now(), tags };
      return tags;
    });
  };

  const api: RuntimeImages = {
    resumeBaseBuild,
    defaultBase: DEFAULT_BASE,
    runtimeRepo: RUNTIME_REPO,
    dataDir: buildDataDir,
    isBuilding: (name) => buildingImages.has(name),
    localImageTurn,
    kickImageBuild,
    buildDerived: (rec, o = {}) => {
      const id = randomUUID();
      const had = store.getDerivedImage(rec.name);
      if (had && had.machine !== DERIVED_HERE) {
        // The record's creator is told how it ended, as when the record is written at the start.
        buildLogs.set(rec.name, { id, pending: { ...rec, createdBy: had.createdBy, basePackages: rec.basePackages ?? had.basePackages ?? [], since: had.builtAt ?? null, onWritten: o.onWritten } });
        // What a restart in the middle leaves, in the record's error alone: the
        // lists say its last Rebuild here did not finish (READY with an error),
        // as a build of this machine's is marked failed (HB-1572 review A). Its
        // failure replaces it, its success clears it; shown as building until then.
        store.noteDerivedRebuild(rec.name, INTERRUPTED_REBUILD, had.builtAt ?? null);
      } else {
        store.upsertDerivedImage({ ...rec, buildId: id, machine: DERIVED_HERE });
        buildLogs.set(rec.name, { id });
        o.onWritten?.();
      }
      kickImageBuild(rec.name);
      return id;
    },
    readBuildPage: (name, id, after) => {
      const entry = buildLogs.get(name);
      return entry?.id === id ? (entry.log?.readPage(after) ?? 'unopened') : undefined;
    },
    shownRecord: (rec) => {
      const p = buildLogs.get(rec.name)?.pending;
      return p && !p.outcome ? { ...rec, status: 'BUILDING', error: null, base: p.base, dockerfile: p.dockerfile, basePackages: p.basePackages } : rec;
    },
    pendingBuild: (name) => {
      const entry = buildLogs.get(name);
      const p = entry?.pending;
      if (!entry || !p || p.outcome?.ok) return undefined;
      if (p.outcome && (store.getDerivedImage(name)?.builtAt ?? null) !== p.since) return undefined;
      return p.outcome ? { id: entry.id, status: 'FAILED', error: p.outcome.error ?? null } : { id: entry.id, status: 'BUILDING', error: null };
    },
    forgetDerived: async (name) => {
      await removeBuildLogs(name, buildDataDir);
      store.deleteDerivedImage(name);
      buildLogs.delete(name);
      localTagsRead.clear();
    },
    listDerived: async () => {
      const recs = store.listDerivedImages();
      // This machine's tags, for a record whose machine is not known: one whose
      // tag is not here was most likely built on a runner by an older release.
      // Read once and kept (localTagsRead), not on every request (HB-1572 review 1).
      const localId = store.localHostId();
      const tags = localId && recs.some((d) => !d.machine) ? await localTagsNow(localId) : undefined;
      const machineOf = (d: DerivedImage): DerivedMachine => {
        if (d.machine === DERIVED_HERE) return { here: true };
        if (!d.machine) return { unknown: true, ...(tags ? { onThisMachine: tags.has(d.tag) } : {}) };
        const host = store.getHost(d.machine);
        return !host ? { removed: true } : host.kind === 'local' ? { here: true } : { name: host.name };
      };
      return recs.map((d) => {
        const { buildId: _buildId, machine: _machine, ...img } = api.shownRecord(d);
        return {
          ...img,
          machine: machineOf(d),
          ...(api.pendingBuild(d.name)?.status === 'BUILDING' ? { rebuildingHere: true as const } : {}),
          pinnedBy: store.agentsPinnedToImage(d.tag).length,
        };
      });
    },
    copyOf: (rec) => {
      if (!rec.machine || rec.machine === DERIVED_HERE || api.pendingBuild(rec.name)?.status === 'BUILDING') return undefined;
      const host = store.getHost(rec.machine);
      return host && host.kind !== 'local' ? host.name : undefined;
    },
    derivedOfTag: (tag) => {
      const name = tag.split(':derived-')[1];
      const rec = name ? store.getDerivedImage(name) : undefined;
      if (!rec) return undefined;
      const copy = api.copyOf(rec);
      return { name: rec.name, ...(copy ? { copyOf: copy } : {}) };
    },
    leftBehind: (rec, inUse) => {
      const runner = api.copyOf(rec);
      if (runner) return `Its image stays on ${runner}: docker rmi ${rec.tag} there frees the space, once no container there uses it.`;
      if (!rec.machine && inUse && !inUse.tags.some((t) => t.tag === rec.tag)) {
        return `It was not on this machine: if a runner built it, its image stays there, and docker rmi ${rec.tag} there frees the space.`;
      }
      return undefined;
    },
    ownsCheckTag: async (tag, localHostId) => {
      // An Install's stage is the copy under way (or one a restart left), never a build's check to list or delete (HB-2032).
      if (INSTALL_STAGE.test(checkTag(tag))) return false;
      const name = tag.slice(RUNTIME_REPO.length + 1);
      const derived = name.startsWith('derived-') ? name.slice('derived-'.length) : undefined;
      if (derived && store.getDerivedImage(derived)?.tag === tag) return true;
      const facts = await providerFor(localHostId).images?.inspectImage(checkTag(tag)).catch(() => undefined);
      return facts?.labels['org.hatchabot.rebuilt-from-recipe'] === '1'
        || (!!derived && facts?.labels['org.hatchabot.derived'] === derived);
    },
    readImagesInUse,
    defaultRefusal,
    derivedBase,
    imageBlockers,
    baseBuildNow: () => baseBuild,
    startBaseBuild,
    distTags,
    stop: () => {
      const halt = baseHalt; baseHalt = undefined; halt?.();
      derivedHalt.abort();
      derivedHalt = new AbortController();
    },
  };
  return { api, claimBaseBuilds };
}

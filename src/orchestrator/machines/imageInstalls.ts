import { randomUUID } from 'node:crypto';
import { isPublishedRelease } from '../../openclaw/compatibility.js';
import { trackedWork } from '../../util/appShutdown.js';
import type { Host } from '../../domain/types.js';
import { imageRepository } from '../../domain/imageRepository.js';
import { parseByteSize, type ImageFacts, type RuntimeProvider } from '../../providers/provider.js';
import { publishedRuntimeImage } from '../../providers/releaseManifest.js';
import type { Store } from '../../store/store.js';
import { beginOperation, currentBootId, type OperationRecorder } from '../coordination/operations.js';
import { BUILD_INPUTS_LABEL } from './buildInputs.js';
import { INSTALL_STAGE } from './derivedImage.js';
import { canonicalTag, DaemonUnreachable, ImageBusy, imageTagsOf, ImageTurnsStopped, type DaemonMap, type TagKey } from './imageTagTurns.js';
import { installRuntimeImage, PULL_CEILING_MS } from './runnerSetup.js';
import { someNames, UnknownFollowerVersion } from './runtimeImages.js';
import { followerSitesOf, publishTag, PublishRefused, readTagId, TagUnread, type FollowerSite } from './tagPublish.js';

export { INSTALL_STAGE };

/** One copy of this machine's runtime image onto a runner, as GET and POST /v1/hosts/:id/install-image answer it. */
export type ImageCopy = {
  startedAt: string; bytes: number; total?: number; done: boolean; ok?: boolean; error?: string; finishedAt?: string; pulled?: string;
  /** Installed, but the published image a runner on another CPU pulled is not built as this machine's is: how (HB-1189). */
  differs?: string;
};

/**
 * Install image on a runner (HB-0808).
 * Copy this box's runtime image onto a runner (docker save | docker -H load).
 * Slow — minutes for a multi-GB image — so the UI treats it as a long job.
 *
 * By the image's id, not its name (design S91 §3.6, HB-2032). The name
 * HATCHABOT_IMAGE gives this machine's image is read once, by one inspect
 * that answers its full id and that image's labels (its OpenClaw, extra
 * packages and build inputs), and the id is named here by a private tag, the
 * stage (`<repo>-check:<uuid>`). Only the stage is copied (`docker save` of
 * one name: never every tag of a bare repository), or made there on a runner
 * of another CPU; nothing writes the runner's own name while it is slow. The
 * followers are asked before any byte moves, on the rule the publication
 * asks them by (`followersOf`): every row on the runner's Docker, and rows
 * whose Docker has not answered. Then the stage there is checked against
 * what was read here, and in that name's publish turn (imageTagTurns.ts) its
 * OpenClaw against the followers once more (`publishTag`, tagPublish.ts), and
 * named. A Promote here during the copy changes nothing of what goes there,
 * and the runner's name moves only to an image checked.
 *
 * The runner's name is claimed for the whole copy (the build claim, taken
 * once or not at all). Today only Install takes that claim, so it refuses a
 * second Install to the same Docker (a runner added under two addresses);
 * builds take it once they move onto it (design S91 B3). It refuses no pin
 * (the owner's decision D1: an Install judges pinned agents by their version
 * as it names the image, as Promote does). Its end: the stages' removal is
 * started on both machines, then the job says how it ended, and the claim
 * is let go once the removal has ended (UNSTAGE_MS at most on each machine):
 * the next Install to that runner waits for it, so nobody is refused by a
 * claim the page no longer shows. Stages a restart left go at the next
 * Install to that runner (the operation's params name them; STAGE_TRIES
 * tries at most); this machine's stages that no Install under way names go
 * at the next Install to any runner (`sweepHere`, STAGE_SWEEP at a time).
 *
 * Its state, sorted (HB-0809):
 *  - `imageCopies`: the copy under way or last made per runner (a cache: the
 *    bytes copied so far, the stop of the one under way, its stage). The
 *    copy is an operation on disk, so a restart in the middle reads
 *    "interrupted: Install again". No timer.
 *
 * Nothing here knows about HTTP: a route checks who is asking (the machine's
 * owner), asks this, and words the answer.
 */
export interface ImageInstalls {
  /** How the copy to this runner stands: the one in memory, else how its last record ended, else idle. */
  status(hostId: string): Record<string, unknown>;
  /** Start a copy to this runner, or the one under way: one per runner. `finished` never rejects. */
  start(host: Host, dockerHost: string, requestedBy: string): { job: ImageCopy; finished: Promise<ImageCopy> };
  /** A copy to this runner is under way in this process: its removal waits for it (HB-1025), or stops it (`stop`). */
  underWay(hostId: string): boolean;
  /**
   * Stop the copy under way to this runner (Remove anyway, HB-1254): its docker
   * is killed and its operation fails "Stopped: <why>". Resolves once it has
   * ended; at once when none is under way.
   */
  stop(hostId: string, why: string): Promise<void>;
}

/** What the copies need from the process they run in. Functions only, so a test hands them fakes. */
export interface ImageInstallsDeps {
  store: Store;
  /** Who records an image copy's operation (its row, and the journal its lines go to). */
  operations: OperationRecorder;
  /** The runtime provider of a host (this machine, or a runner). Throws on an unknown host. */
  providerFor: (hostId: string) => RuntimeProvider;
  /** A line to the log AND to the agent's timeline. */
  trace: (agentId?: string) => (event: string, detail: Record<string, unknown>) => void;
  /** The fleet's default runtime image, as the service started with it (HATCHABOT_IMAGE): the image a copy installs. */
  defaultBase: string;
}

/** The words for an install that went ahead on a published image not built as this machine's is (HB-1189). */
export const installedDiffers = (how: string): string =>
  `It is not built quite as this machine's image is: ${how}. Only extra packages can be built again on a runner of another CPU; agents there run it as it is.`;

/**
 * The longest an Install holds its runner's claim, its own limit: a pull of
 * the published image, then a build of the extra packages on it, or the copy
 * (installRuntimeImage's limits).
 */
export const INSTALL_LIMIT_MS = PULL_CEILING_MS + 3 * 3600_000;

const OPENCLAW_LABEL = 'org.agentclaw.openclaw-version';
const EXTRAS_LABEL = 'org.hatchabot.extra-packages';

/** An image's extra packages as its label says them, as the image listing reads them (dockerImages.ts listImageTags). */
const extrasOf = (label: string | undefined): string[] => String(label ?? '').split(/[\s,]+/).filter((p) => /^[a-z0-9][a-z0-9+.-]*$/.test(p));

/** A new stage for an Install of `image`: `<its repository>-check:<uuid>`, a name nothing else writes (INSTALL_STAGE). */
export const installStage = (image: string): string => `${imageRepository(image)}-check:${randomUUID()}`;

/** How long removing a stage is waited for, on each machine: a runner that stopped answering holds no Install's end for long. */
export const UNSTAGE_MS = 15_000;
/** How many Installs to a runner try to remove a stage a restart left there before it is left to `docker rmi` by hand. */
export const STAGE_TRIES = 3;
/** The most stages on this machine one Install removes (sweepHere). */
const STAGE_SWEEP = 10;

/** Docker's own answer for a name it does not have. */
const NO_SUCH_IMAGE = /No such image/i;
const said = (err: unknown): string => {
  const e = err as { message?: unknown; userMessage?: unknown };
  return `${String(e?.message ?? '')} ${String(e?.userMessage ?? '')}`.trim();
};
const shortId = (id: string): string => id.replace(/^sha256:/, '').slice(0, 12);

/**
 * Followers that would be stranded, named (HB-1061), each under the machine
 * it was counted on (`machineOf`): the runner, another row of its Docker, a
 * row whose Docker has not answered, the row a move leaves or an import
 * brings it onto.
 */
const strandedWords = (version: string | undefined, image: string, runner: string, sites: FollowerSite[], machineOf: (hostId: string) => string): string => {
  const byMachine = new Map<string, string[]>();
  for (const f of sites) {
    const at = machineOf(f.hostId);
    byMachine.set(at, [...(byMachine.get(at) ?? []), f.name]);
  }
  const named = [...byMachine].map(([at, names]) => `on ${at}: ${someNames(names)}`).join('; ');
  return `This machine's image runs OpenClaw ${version}, which cannot read the data of agents already on 2026.8 or newer that would run it as ${image} on ${runner}'s Docker (${named}). Installed as that runner's default, their next rebuild would fail: make this machine's default 2026.8 or newer first (Settings → Advanced → Runtime images), then install it.`;
};

export function createImageInstalls(deps: ImageInstallsDeps): ImageInstalls {
  const { store, providerFor, trace } = deps;
  const tags = imageTagsOf(store);
  const machineOf = (hostId: string) => store.getHost(hostId)?.name ?? 'a machine no longer listed';

  // The Retry a copy that failed offers (operations.ts).
  const INSTALL_AGAIN = { actions: [{ action: 'install-again', label: 'Install again' }], recommended: 'install-again' };
  const imageCopies = new Map<string, { job: ImageCopy; finished: Promise<ImageCopy>; stopper: AbortController; stage: string; over: boolean }>();
  type Copy = NonNullable<ReturnType<typeof imageCopies.get>>;

  const status: ImageInstalls['status'] = (hostId) => {
    const live = imageCopies.get(hostId)?.job;
    if (live) return live;
    // After a restart the job in memory is gone; its record says how it ended
    // (an interrupted one is "interrupted", not idle: the copy did not finish).
    const op = store.listMachineOperations([hostId], 20).find((o) => o.kind === 'install-image');
    if (!op) return { idle: true };
    const over = !['queued', 'running'].includes(op.status) || op.bootId !== currentBootId();
    return {
      startedAt: op.requestedAt, bytes: 0, done: over, ok: op.status === 'succeeded',
      ...(op.status === 'succeeded' ? {} : { error: op.outcome ?? 'The image copy was interrupted by a restart.' }),
      // How the image installed differs, kept whole in the record (the outcome is cut at 600; HB-1189 review).
      ...(op.status === 'succeeded' && typeof op.params?.differs === 'string' ? { differs: op.params.differs } : {}),
      // The published image a runner on another CPU pulled, as the copy in memory says it (HB-1451).
      ...(op.status === 'succeeded' && typeof op.params?.pulled === 'string' ? { pulled: op.params.pulled } : {}),
      ...(op.finishedAt ? { finishedAt: op.finishedAt } : {}),
      interrupted: op.status === 'interrupted' || (op.status === 'running' && op.bootId !== currentBootId()) || /interrupted by a restart/.test(op.outcome ?? '') || undefined,
      operation: op.id,
    };
  };

  /**
   * The name `stage` gone from one machine: true when it is gone (removed, or
   * Docker says it has no such name), waited for UNSTAGE_MS at most. Only the
   * name goes: the image stays while another name or a container holds it.
   */
  const unstageOn = async (stage: string, p: RuntimeProvider): Promise<boolean> => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<boolean>((done) => { timer = setTimeout(() => done(false), UNSTAGE_MS); timer.unref(); });
    const removed = Promise.resolve().then(() => p.removeImageTag(stage)).then(() => true, (err: unknown) => NO_SUCH_IMAGE.test(said(err)));
    try { return await Promise.race([removed, late]); } finally { clearTimeout(timer); }
  };

  /**
   * The stages earlier Installs to this runner left (a restart in the middle
   * of one), there and here: each named in its operation's params once that
   * operation has ended, not yet said to be gone from the runner, and tried
   * fewer than STAGE_TRIES times. Each try is one `docker rmi` on each
   * machine, UNSTAGE_MS at most; one left here goes at a later sweep.
   */
  const unstageLeftOvers = async (hostId: string, now: string, here: RuntimeProvider, there: RuntimeProvider, signal: AbortSignal): Promise<void> => {
    const left = store.listMachineOperations([hostId], 20).filter((o) => o.kind === 'install-image' && o.id !== now
      && typeof o.params?.stage === 'string' && INSTALL_STAGE.test(o.params.stage) && o.params.stageRemoved !== true
      && Number(o.params.stageTries ?? 0) < STAGE_TRIES
      && (!['queued', 'running'].includes(o.status) || o.bootId !== currentBootId()));
    for (const o of left) {
      if (signal.aborted) return;
      const [, gone] = await Promise.all([unstageOn(o.params.stage as string, here), unstageOn(o.params.stage as string, there)]);
      store.updateOperation(o.id, { params: { ...o.params, ...(gone ? { stageRemoved: true } : { stageTries: Number(o.params.stageTries ?? 0) + 1 }) } });
    }
  };

  /**
   * This machine's stages (`<repo>-check:<uuid>`, INSTALL_STAGE) that no
   * Install under way in this process names: those of a runner never
   * installed again, or removed, or of a restart in the middle of an
   * Install. Not one on an image a container uses (docker refuses to take
   * the last name of such an image, and would at every Install; a stage
   * there holds no space the container does not). At most STAGE_SWEEP of
   * them at one Install, one `docker rmi` each, UNSTAGE_MS at most.
   */
  const sweepHere = async (here: RuntimeProvider): Promise<void> => {
    const listed = await Promise.resolve().then(() => here.imagesInUse()).catch(() => undefined);
    if (!listed) return;
    const used = new Set(listed.containers.map((c) => shortId(c.imageId)));
    const named = new Set([...imageCopies.values()].filter((c) => !c.over).map((c) => c.stage));
    const stale = listed.tags.filter((t) => INSTALL_STAGE.test(t.tag) && !named.has(t.tag) && !used.has(shortId(t.imageId))).slice(0, STAGE_SWEEP);
    for (const t of stale) await unstageOn(t.tag, here);
  };

  const start: ImageInstalls['start'] = (host, dockerHost, requestedBy) => {
    const prior = imageCopies.get(host.id);
    if (prior && !prior.job.done) return prior;
    const image = deps.defaultBase;
    const local = store.localHostId();
    const stage = installStage(image);
    const job: ImageCopy = { startedAt: new Date().toISOString(), bytes: 0, done: false };
    // Its stop (Remove anyway): the install's docker killed, wherever it is (HB-1254).
    const stopper = new AbortController();
    const { signal } = stopper;
    const stoppedWith = () => `Stopped: ${String(signal.reason)}`;
    /** Its operation failed with the job's error, if nothing has ended it (a throw). */
    let failIfOpen: (() => void) | undefined;
    const copy: Copy = { job, stopper, stage, over: false, finished: undefined as unknown as Promise<ImageCopy> };
    // The copy is this runner's from here, before anything is awaited: two
    // requests at once (a double click, two tabs) both found none and started
    // two multi-GB copies (audit, 2026-10-22).
    copy.finished = trackedWork(async () => {
      // The last copy to this runner may still be removing its stages, its
      // claim held (UNSTAGE_MS at most on each machine): this one waits for it.
      if (prior) await prior.finished;
      trace()('host.image_copy_started', { host: host.id, image });
      // On disk (operations.ts): a restart in the middle leaves "interrupted —
      // Install again", and the Activity list shows it (GET /v1/events). Its
      // stage is named before it is made, for the next Install to remove one
      // a restart left behind.
      const op = beginOperation(deps.operations, 'install-image', null, { image, host: host.name, stage }, { hostId: host.id, requestedBy });
      let settled = false;
      failIfOpen = () => { if (!settled) { settled = true; op.fail(job.error ?? 'Image install failed.', INSTALL_AGAIN); } };
      const params = (more: Record<string, unknown>) => { if (Object.keys(more).length) store.updateOperation(op.id, { params: { ...op.get().params, ...more } }); };
      const refused = (error: string, again?: typeof INSTALL_AGAIN) => {
        Object.assign(job, { done: true, ok: false, error, finishedAt: new Date().toISOString() });
        trace()('host.image_copy_failed', { host: host.id, bytes: job.bytes, error });
        settled = true;
        op.fail(error, again);
        return job;
      };
      // Stopped, not failed: no "Install again" (the runner is going).
      const stoppedNow = () => {
        const error = stoppedWith();
        Object.assign(job, { done: true, ok: false, error, finishedAt: new Date().toISOString() });
        trace()('host.image_copy_failed', { host: host.id, bytes: job.bytes, stopped: true, error });
        settled = true;
        op.fail(error);
        return job;
      };
      // A runner's name that is a digest is found there only on an image
      // pulled from its registry: a copy carries no registry digest, so it
      // cannot be given that name, and a runner pulls it itself when an agent
      // there is made (docker run pulls a missing image).
      if (!canonicalTag(image)) {
        return refused(`This machine's default image is named by its digest (${image}), and a copy cannot be given that name on ${host.name}: a digest names only an image pulled from its registry. Nothing was installed. ${host.name} pulls that image itself when an agent there is made; or pull it there by hand (docker pull ${image}).`);
      }
      if (signal.aborted) return stoppedNow();
      const there = providerFor(host.id);
      const here = local ? providerFor(local) : undefined;
      if (!here?.images) return refused("This machine's images could not be read, so nothing was copied. Try again in a moment.", INSTALL_AGAIN);
      const hostIds = [...new Set([...(local ? [local] : []), ...store.listRunnerHostIds()])];
      // The runner's name, by the daemon it is on (imageTagTurns.ts), asked before anything is claimed.
      let key: TagKey;
      try { key = (await tags.publishKeys([{ hostId: host.id, provider: there, tag: image }]))[0]!; }
      catch (err) {
        if (!(err instanceof DaemonUnreachable)) throw err;
        return refused(`Could not reach ${host.name}'s Docker to ask which daemon it is, so nothing was copied. Install it again once it answers.`, INSTALL_AGAIN);
      }
      /** Whether the copy there began: a stage can be on the runner only then. */
      let copying = false;
      /**
       * Its end: the stages' removal started (here, and there unless the
       * runner is going), then `end` says how it ended, and the claim is let
       * go once the removal has ended. `more`: params the record keeps.
       */
      const finish = async (end: () => ImageCopy, more: Record<string, unknown> = {}, runnerToo = true): Promise<ImageCopy> => {
        params(more);
        const onRunner = runnerToo && copying;
        const removing = Promise.all([unstageOn(stage, here), onRunner ? unstageOn(stage, there) : Promise.resolve(!copying)]);
        const ended = end();
        const [, goneThere] = await removing;
        if (goneThere) params({ stageRemoved: true });
        return ended;
      };
      const claim = { what: 'Install image from this machine', until: Date.now() + INSTALL_LIMIT_MS, stage, rebuild: false };
      return tags.claimImage(key, claim, () => underClaim()).catch((err: unknown) => {
        if (!(err instanceof ImageBusy)) throw err;
        return refused(`${image} is being made on ${host.name} just now (${err.what}, since ${err.startedAt}), so nothing was copied. Install it again once that is done.`, INSTALL_AGAIN);
      });

      /** The rest, holding the claim on the runner's name. */
      async function underClaim(): Promise<ImageCopy> {
        if (signal.aborted) return stoppedNow();
        await unstageLeftOvers(host.id, op.id, here!, there, signal);
        if (signal.aborted) return stoppedNow();
        // ---- this machine's image, by its id ----
        // One inspect of the name: the id it names now, and that image's labels, in the same answer.
        let facts: ImageFacts;
        try { facts = await here!.images!.inspectImage(image); }
        catch (err) {
          // No such image here is no passing glitch: said by its name, as the copy (docker save) said it before (review of HB-1188).
          if (NO_SUCH_IMAGE.test(said(err))) return refused(`There is no image ${image} on this machine, so nothing was copied: build or pull it here first.`);
          return refused(`Docker on this machine did not say what ${image} is just now, so nothing was copied. Try again in a moment.`, INSTALL_AGAIN);
        }
        const id = facts.id;
        if (!id) return refused(`Docker on this machine did not say what ${image} is just now, so nothing was copied. Try again in a moment.`, INSTALL_AGAIN);
        // Its OpenClaw by its label, as the listing reads it; asked by id when the facts do not carry it.
        const version = facts.labels[OPENCLAW_LABEL] || (await here!.currentImageInfo(id).catch(() => undefined))?.openclawVersion;
        // Its extra packages, which a runner on another CPU has built onto the published image (HB-1062).
        const extraPackages = extrasOf(facts.labels[EXTRAS_LABEL]);
        const buildInputs = facts.labels[BUILD_INPUTS_LABEL] || undefined;
        // Its size, for how far the copy has come only.
        const listed = await here!.listImageTags().catch(() => []);
        const row = listed.find((t) => t.fullImageId === id) ?? listed.find((t) => t.tag === image);
        job.total = row?.size ? parseByteSize(row.size) || undefined : undefined;
        await sweepHere(here!);
        if (signal.aborted) return stoppedNow();
        // Named by its id: what is copied is this image, whatever its name says later.
        try { await here!.tagImage(id, stage); }
        catch (err) { return refused(`Could not name this machine's image for the copy (${said(err).slice(0, 200)}), so nothing was copied. Try again in a moment.`, INSTALL_AGAIN); }
        try { return await copyAndPublish(facts, version, extraPackages, buildInputs); }
        finally {
          // An end not settled there (a throw): its stages go all the same.
          if (!settled) await Promise.all([unstageOn(stage, here!), copying ? unstageOn(stage, there) : true]);
        }
      }

      /** The runner's name read, the followers asked, the stage copied, checked there and published. */
      async function copyAndPublish(facts: ImageFacts, version: string | undefined, extraPackages: string[], buildInputs: string | undefined): Promise<ImageCopy> {
        // The runner's name as it is now: the one image its publication may replace.
        let before: string | null;
        try {
          const now = await readTagId(there, key.tag);
          before = 'id' in now ? now.id : null;
        } catch (err) {
          if (!(err instanceof TagUnread)) throw err;
          return finish(() => refused(`Docker on ${host.name} did not say what ${image} names there now, so nothing was copied. Install it again once it answers.`, INSTALL_AGAIN));
        }
        if (signal.aborted) return finish(stoppedNow, {}, false);
        // The image becomes that runner's default: Promote's check, made for
        // the runner's own followers. A copy of an older OpenClaw went in over
        // agents already migrated past it, and their next rebuild could not
        // read their data (HB-1061). Everyone who runs that name on that
        // Docker: one pinned to it too, when HATCHABOT_IMAGE names a version
        // tag (HB-1187); an agent on another row of it, or on a row whose
        // Docker has not answered (it may be this one), or moving off it. One
        // whose version could not be read is not taken as safe (HB-2031).
        // Asked here, before any byte moves, on the rule the publication asks
        // by (followersOf), and again of the copy itself as it is named.
        const daemonsNow = await tags.resolveDaemons(hostIds, providerFor);
        let stuck: FollowerSite[];
        try { stuck = await followerSitesOf({ store, provider: there, key, daemons: daemonsNow, defaultBase: image, version }); }
        catch (err) {
          if (!(err instanceof UnknownFollowerVersion)) throw err;
          return finish(() => refused(unknownWords(version, err, daemonsNow), INSTALL_AGAIN));
        }
        if (stuck.length) return finish(() => refused(strandedWords(version, image, host.name, stuck, machineOf)));
        if (signal.aborted) return finish(stoppedNow, {}, false);
        // A runner on another CPU pulls the published image of the same OpenClaw
        // instead (installRuntimeImage): the one this release's manifest names,
        // by digest (#47, 2026-10-10); by tag only for a release made before manifests.
        const found = version && isPublishedRelease(version) ? await publishedRuntimeImage(version) : undefined;
        const published = found && !('problem' in found) ? found : undefined;
        const unpublished = found && 'problem' in found ? found.problem : undefined;
        if (signal.aborted) return finish(stoppedNow, {}, false);
        copying = true;
        const r = await installRuntimeImage(dockerHost, { image, stage, total: job.total, published, unpublished, extraPackages, buildInputs, signal, onProgress: (p) => { job.bytes = p.bytes; } });
        // Stopped: the runner is going, and is not asked again.
        if (signal.aborted || (!r.ok && r.stopped)) return finish(stoppedNow, {}, false);
        if (!r.ok) return finish(() => refused(`Image install failed: ${r.error}`, INSTALL_AGAIN));
        // ---- the copy there, checked against what was read here ----
        const staged = await stagedThere(r.pulled !== undefined, facts, version, extraPackages, buildInputs);
        if ('problem' in staged) return finish(() => refused(staged.problem, INSTALL_AGAIN));
        // ---- named, in the runner's name's turn ----
        const daemons = await tags.resolveDaemons(hostIds, providerFor);
        try {
          await tags.inTurns([key], (held) => publishTag({
            held, key, provider: there, tag: image, from: staged.id, mode: 'replace', expectBefore: before,
            followers: { store, daemons, defaultBase: image, version: staged.version },
            live: () => { if (signal.aborted) throw new Error(stoppedWith()); },
          }), { signal, refused: () => new Error(`${image} on ${host.name} was being changed by something else for too long when the copy was done, so it was not installed: ${host.name} keeps its image. Install it again.`) });
        } catch (err) {
          if (signal.aborted) return finish(stoppedNow, {}, false);
          const stranded = err instanceof PublishRefused && err.why === 'stranded';
          return finish(() => refused(publishWords(err, staged.version ?? version, daemons), stranded ? undefined : INSTALL_AGAIN));
        }
        const differs = r.differs ? installedDiffers(r.differs) : undefined;
        return finish(() => {
          Object.assign(job, { done: true, ok: true, error: undefined, finishedAt: new Date().toISOString(), ...(r.pulled ? { pulled: r.pulled } : {}), ...(differs ? { differs } : {}) });
          trace()('host.image_copied', { host: host.id, bytes: job.bytes, ...(r.pulled ? { pulled: r.pulled } : {}), ...(r.differs ? { differs: r.differs } : {}) });
          settled = true;
          op.done(r.pulled ? `${host.name} pulled the published image ${r.pulled}${extraPackages.length ? `, with this machine's extra packages (${extraPackages.join(', ')}) built onto it` : ''}.${differs ? ` ${differs}` : ''}` : `The runtime image was copied to ${host.name} (${(job.bytes / 1e9).toFixed(1)} GB).`);
          return job;
        }, { ...(differs ? { differs } : {}), ...(r.pulled ? { pulled: r.pulled } : {}) });
      }

      /**
       * The stage on the runner, read there: its id and OpenClaw, when it is
       * the image read here (its OpenClaw, extra packages, the user it runs
       * as, built for the runner's CPU; and, copied rather than pulled, built
       * from the same inputs). Its id there is its own: a daemon with
       * another image store may give the same image another id.
       */
      async function stagedThere(pulled: boolean, facts: ImageFacts, version: string | undefined, extras: string[], inputs: string | undefined): Promise<{ id: string; version: string | undefined } | { problem: string }> {
        const kept = `so it was not installed: ${host.name} keeps its image. Install it again.`;
        const copied = await Promise.resolve().then(() => there.images?.inspectImage(stage)).catch(() => undefined);
        if (!copied) return { problem: `Docker on ${host.name} did not say what the copy there is, ${kept}` };
        const info = await there.currentImageInfo(copied.id).catch(() => undefined);
        const platform = await there.daemonPlatform().catch(() => undefined);
        const runs = copied.labels[OPENCLAW_LABEL] || info?.openclawVersion;
        const otherwise: string[] = [];
        if (runs !== version) otherwise.push(`it runs OpenClaw ${runs ?? 'unknown'}, not ${version ?? 'unknown'}`);
        const theirs = extrasOf(copied.labels[EXTRAS_LABEL]).join(', ');
        if (theirs !== extras.join(', ')) otherwise.push(`its extra packages are ${theirs || 'none'}, not ${extras.join(', ') || 'none'}`);
        if (!pulled && (copied.labels[BUILD_INPUTS_LABEL] || undefined) !== inputs) otherwise.push("it is not built from what this machine's image is built from");
        // A copy runs as the image here does; the published image, and the extra packages built on it, as node.
        const user = pulled ? 'node' : facts.user;
        if (copied.user !== user) otherwise.push(`it runs as ${copied.user || 'root'}, not ${user || 'root'}`);
        if (!info?.platform || !platform) otherwise.push(`which CPU it is built for, or ${host.name} runs on, could not be read`);
        else if (info.platform !== platform) otherwise.push(`it is built for ${info.platform}, and ${host.name} runs ${platform}`);
        if (otherwise.length) return { problem: `The copy on ${host.name} could not be confirmed as the image checked here (${otherwise.join('; ')}), ${kept}` };
        return { id: copied.id, version: runs };
      }

      /**
       * A follower whose version could not be read (HB-2031), named with the
       * machine it is on (its row: the runner, another row of that Docker, or
       * a row whose Docker has not answered since the start), and the way on
       * from there.
       */
      function unknownWords(version: string | undefined, err: UnknownFollowerVersion, daemons: DaemonMap): string {
        const row = err.hostId ? store.getHost(err.hostId) : undefined;
        const at = row?.name ?? host.name;
        const elsewhere = !!row && row.id !== host.id;
        const older = `This machine's image runs OpenClaw ${version}, which cannot read the data of agents already on 2026.8 or newer`;
        const kept = `Nothing was installed: ${host.name} keeps its image.`;
        if (err.why === 'unread') {
          if (elsewhere && daemons.get(row.id) === undefined) {
            return `${older}, and the OpenClaw version of ${err.agent} on ${at} could not be read: ${at}'s Docker has not answered since Hatchabot started, so it may be the Docker ${host.name} is on. ${kept} Install it again once ${at} answers (Settings → Hosts → Check), or pin ${err.agent} to an image of its own.`;
          }
          return `${older}, and the OpenClaw version of ${err.agent} on ${at} could not be read. ${kept} Install it again once Docker ${elsewhere ? `on ${at}` : 'there'} answers for that agent's container; if this repeats while it answers, rebuild that agent first, or pin it to an image of its own.`;
        }
        // Its Retry needs an image there; a 2026.8 or newer one is installed whatever its data is (HB-2031).
        return `${older}, and ${err.agent} on ${at} has no container while its data is still there, so the OpenClaw it last ran is not known. ${kept} Make this machine's default 2026.8 or newer first (Settings → Advanced → Runtime images), then install it. Or, while ${at} still has an image, Retry that agent so that its container is made again (restore it first if it is archived), or delete it, then install again.`;
      }

      /** A refused publication in the Install's words. */
      function publishWords(err: unknown, runs: string | undefined, daemons: DaemonMap): string {
        const kept = `${host.name} keeps its image.`;
        if (err instanceof UnknownFollowerVersion) return unknownWords(runs, err, daemons);
        if (err instanceof ImageTurnsStopped) return `Hatchabot was stopping when the copy to ${host.name} was done, so it was not installed there: ${kept} Install it again once Hatchabot is back.`;
        if (!(err instanceof PublishRefused)) return err instanceof Error ? err.message : `The copy could not be named ${image} on ${host.name}: ${kept}`;
        switch (err.why) {
          case 'stranded': return strandedWords(runs, image, host.name, err.sites.length ? err.sites : err.agents.map((name) => ({ name, hostId: host.id })), machineOf);
          case 'moved': return `${image} on ${host.name} was changed by something else while the copy was made, so the copy was not installed: ${host.name} keeps the image it has now. Install it again if this machine's image should go there.`;
          case 'unread': return `Docker on ${host.name} did not say what ${image} names there now, so the copy was not installed: ${kept} Install it again once it answers.`;
          case 'not-tagged': return `Docker on ${host.name} could not name the copy ${image}, so it was not installed: ${kept} Install it again.`;
          case 'not-confirmed': return `The copy was named ${image} on ${host.name}, and reading that name back did not confirm it: look at that runner's images (docker image inspect ${image}) before using it, or Install it again.`;
          default: return `The copy could not be named ${image} on ${host.name} (${err.message}): ${kept}`;
        }
      }
    }).catch((e: unknown) => {
      // Never left "under way" for good: the next request starts again.
      Object.assign(job, { done: true, ok: false, error: `Image install failed: ${e instanceof Error ? e.message : String(e)}`, finishedAt: new Date().toISOString() });
      failIfOpen?.();
      return job;
    }).then((ended) => { copy.over = true; return ended; });
    imageCopies.set(host.id, copy);
    return copy;
  };

  const underWay: ImageInstalls['underWay'] = (hostId) => {
    const copy = imageCopies.get(hostId);
    return !!copy && !copy.job.done;
  };

  const stop: ImageInstalls['stop'] = async (hostId, why) => {
    const copy = imageCopies.get(hostId);
    if (!copy || copy.job.done) return;
    copy.stopper.abort(why);
    await copy.finished;
  };

  return { status, start, underWay, stop };
}

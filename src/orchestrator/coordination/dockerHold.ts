import type { Agent, AgentState, Host } from '../../domain/types.js';
import type { RuntimeProvider } from '../../providers/provider.js';
import type { Store } from '../../store/store.js';
import { isBusy } from './busy.js';

/**
 * An agent held because this machine's Docker has none of its agents
 * (HB-1733), kept in the store (`agent_holds`, `docker-elsewhere`) so a
 * restart keeps it.
 *
 * On a machine with two Dockers (Docker Engine and Docker Desktop on Linux),
 * Hatchabot on the one without the agents found every container gone, and
 * reconcile marked each agent "runtime missing… tap Retry". A Retry runs
 * `docker volume create` under the agent's own volume name before anything
 * else can fail (the provider's provision), so an empty volume by that name
 * was then there: the doctor's check, which looks for names, passed, and the
 * nightly backup took complete sets of the empty volumes and pruned, within
 * its retention, every set that held the real data, still on the other Docker.
 *
 * So reconcile (src/orchestrator/lifecycle/reconcile.ts, `sweepDockerHolds`)
 * holds this machine's live agents when its Docker answers and has a volume
 * for none of them: each is kept STOPPED, or FAILED, with the words below in
 * place of its reason, and every path that would make its volume (Retry, Start,
 * Rebuild, a rebuild at a start or a wake, the boot's resumed setups and
 * rebuilds, a Restore from the archive) is refused with them, here at the
 * provision (`dockerHoldLeft`) as well as at the routes. Once the Docker has
 * an agent's volume (after the move and a restart, or a restore that put it
 * back), its hold goes and its state and reason are put back
 * (`releaseDockerHold`); reconcile then goes on as before. With one agent or
 * a few, "none of them" can also be a volume removed by hand: its owner's
 * "Rebuild here, empty" (`allowEmptyHere`) lets its next setup or rebuild go
 * on, and make the volume new.
 */
export const DOCKER_HOLD = 'docker-elsewhere' as const;

/** The reason reconcile gives an agent whose container is gone while its Docker has its volume: Retry makes the container again (HB-1732 review 2). */
export const RUNTIME_MISSING_REASON = 'The agent runtime is missing — tap Retry to rebuild it.';

/**
 * An agent whose own failed first setup purged the volume it had made, kept
 * in the store (`agent_holds`, `setup-purged`, its value the time) from just
 * before that purge until a provision makes its volume, a sweep finds it
 * there while no run of its own is under way, or a rollback drops it
 * (HB-1733 reviews 1 and 2). Its runtime ref stays, so its state alone told it apart
 * only while it was FAILED: its Retry (PROVISIONING while it waits on its
 * bot, or cut off by a restart and FAILED with a missing runtime) had no
 * volume and was counted, and on a machine with no other agent's volume, held.
 * The hold, the start's first record, the doctor and the nightly backup leave
 * it out of the agents whose volumes this Docker should have.
 */
export const SETUP_PURGED = 'setup-purged' as const;

/** What is kept for a held agent. */
export interface DockerHold {
  /** The docker context asked when it was held, when one was named. */
  context?: string;
  /** Its state when it was held. */
  was: AgentState;
  /** The failure displayed before the hold took over. */
  priorFailure?: string;
  /** Its owner chose "Rebuild here, empty": its next setup or rebuild lets the hold go and makes the volume. */
  here?: true;
  /**
   * Held by itself: its volume was not on this Docker while others' were, or
   * a setup, a rebuild or a restore asked for it alone (HB-1739). Its words
   * say its volume is not here (`volumeGoneWords`), not that the Docker has
   * none of the agents.
   */
  alone?: true;
  /** Held by itself: its volume's name, which its words give for the copy (HB-1739 review 1 #3). */
  volume?: string;
  /**
   * Its last setup's own error, when that setup failed and it has not run
   * since: shown beside the hold's words (`heldReason`), so a setup that never
   * finished still says why (HB-1739 review 1 #2).
   */
  setupError?: string;
  /**
   * Its volume was there at the last look, but containers that are not
   * Hatchabot's could still write into it (a copy made by hand, HB-1743): the
   * names, which its words give, so its reason and every refusal say why it
   * is still held (S14 review 1 #2). Gone when its volume is not there again.
   */
  copying?: string[];
  /**
   * The docker context Hatchabot was on when those names were seen, which
   * they are on, for the command its words give: not `context`, the one the
   * hold was made on, which the move its words ask for leaves (S14 review 2
   * #1). None with DOCKER_HOST set.
   */
  copyingContext?: string;
  at: string;
}

/** A host of this machine: one whose settings name no Docker endpoint (a runner's do), as the doctor, the nightly backup and uninstall tell them apart. */
export function isThisMachine(host: Host): boolean {
  const dockerHost = host.settings?.dockerHost;
  return !(typeof dockerHost === 'string' && dockerHost.trim());
}

/**
 * One of this machine's live agents, as the hold counts them (its host is
 * the caller's to judge, `isThisMachine`): not deleted or being deleted, with
 * a runtime, and not one whose first setup failed and purged its volume
 * (`SETUP_PURGED`, whatever its state since: its Retry waiting on its bot, or
 * cut off by a restart), unless it is held already. When no volumes are
 * present, a FAILED agent with an unrelated reason still does not establish
 * a whole-machine hold. When other volumes are present, only a recorded
 * purge explains why this agent needs no volume.
 */
export function liveForHold(store: Pick<Store, 'agentHold'>, a: Agent, someVolumesPresent = false): boolean {
  if (a.state === 'DELETED' || a.state === 'DELETING' || !a.runtimeRef) return false;
  if (dockerHoldOf(store, a.id)) return true;
  if (store.agentHold(a.id, SETUP_PURGED) !== undefined) return false;
  return someVolumesPresent || a.state !== 'FAILED' || a.stateReason === RUNTIME_MISSING_REASON;
}

/** The store, as much of it as a hold reads and writes. */
export type DockerHoldStore = Pick<Store, 'agentHold' | 'agentHolds' | 'setAgentHold' | 'replaceAgentHold' | 'clearAgentHold' | 'getAgent' | 'getHost' | 'setAgentState' | 'markNotStarted' | 'transact' | 'activeOperationFor' | 'listEvents'>;

/** The hold's words: the agent's reason while it is held, and what every refused Retry, Start and Rebuild answers. */
export function dockerHoldWords(context?: string): string {
  const which = context ? `the docker context "${context}"` : 'the Docker it is set to';
  return `Held: Hatchabot's Docker (${which}) has none of this machine's agents, neither container nor volume, so they are likely on another Docker. `
    + 'Set DOCKER_CONTEXT=<the context that has them> in .env, then restart Hatchabot (hatchabot doctor helps find it). '
    + 'Retry, Start and Rebuild wait until then, so that no empty volume is made under its name here. '
    + 'If its data is gone on purpose (its volume removed by hand), choose "Rebuild here, empty". '
    + 'If its container may still run on the other Docker, stop it there first (docker --context <it> stop <its container>), or both answer its bot.';
}

/** Where an agent held by itself is, for its words: the context asked, and its volume for the copy. */
export type VolumeGoneWhere = Pick<DockerHold, 'context' | 'volume'>;

/**
 * The words of an agent held by itself (HB-1739): the Docker Hatchabot is on
 * answers, and its volume is not there, while it had one (a runtime, and no
 * failed first setup's purge). A Retry, Start or Rebuild here would make an
 * empty volume under its name, which the nightly backup then took for its
 * newest copy. Three ways on, in this order (review 1 #3): the move, only
 * when the Docker that has its volume has the other agents' too (else it
 * strands them, which are here); a copy of its volume here, which keeps what
 * came after its last backup; and "Rebuild here, empty", then its newest
 * backup. The copy is named, not given as a command: pasted from a page, a
 * pipe made the volume here, empty, whatever it read, and the hold let it go
 * (review 2 #1). Its playbook entry has the procedure, Hatchabot and its
 * container stopped, that makes nothing here unless it read the volume. The
 * doctor is named only where it looks: on a context.
 */
export function volumeGoneWords(where: VolumeGoneWhere = {}): string {
  const { context } = where;
  const which = context ? `the docker context "${context}"` : 'the Docker it is set to';
  return `Held: its volume is not on Hatchabot's Docker (${which}), so a Retry here would start it empty; Retry, Start and Rebuild wait until its volume is there. `
    + `If it is on another Docker that has the other agents' volumes too, set DOCKER_CONTEXT=<that context> in .env, then restart Hatchabot${context ? ' (hatchabot doctor names the agents whose volumes are not here)' : ''}. `
    + `If only its volume is there, copy its volume${where.volume ? ` (${where.volume})` : ''} here with Hatchabot stopped and its container on the other Docker stopped, as Hatchabot's troubleshooting entry for "Held: its volume is not on Hatchabot's Docker" says (docs/troubleshooting/docker-disk-and-memory.md). `
    + 'Otherwise (its data gone: its volume removed by hand, or a first setup that never finished), choose "Rebuild here, empty", then restore its newest backup. '
    + 'If its container may still run on the other Docker, stop it there first (docker --context <that context> stop <its container>), or both answer its bot.';
}

/**
 * What a setup, a rebuild or a restore is told when the Docker did not
 * answer whether the volume of an agent that had one is there (HB-1739):
 * nothing is decided, and nothing is made, as a volume made now may be an
 * empty one in place of its own.
 */
export function volumesUnansweredWords(context?: string): string {
  const which = context ? `the docker context "${context}"` : 'the Docker it is set to';
  return `Hatchabot's Docker (${which}) did not answer whether its volume is there, so nothing was made: a volume made now could be an empty one in place of its own. Try again once that Docker answers (hatchabot doctor says why it does not).`;
}

/**
 * The words a hold answers with: of its own volume, or of the Docker having
 * none of the agents. While a copy into its volume may still be under way
 * (its volume there, names noted), the containers that can still write into
 * it, alone: the hold's own words said to move Hatchabot or copy the volume,
 * which its owner has just done, and named the Docker it was held on, which
 * the move leaves (S14 review 2 #1).
 */
export function holdWords(hold: Pick<DockerHold, 'context' | 'alone' | 'volume' | 'copying' | 'copyingContext'>): string {
  if (hold.copying?.length) return copyingWords(hold.copying, hold.copyingContext);
  return hold.alone ? volumeGoneWords(hold) : dockerHoldWords(hold.context);
}

/**
 * Why a held agent whose volume is there now is still held (HB-1743, S14
 * review 1 #2): the containers that are not Hatchabot's that can still write
 * into it, named, and when it is let go. Its hold's words alone said to set
 * DOCKER_CONTEXT and restart, or to copy its volume, which its owner may
 * just have done.
 */
export function copyingWords(names: string[], context?: string): string {
  const one = names.length === 1;
  const which = names.map((n) => n.slice(0, 120)).join(', ');
  const docker = context ? `Hatchabot's Docker (the docker context "${context}")` : "Hatchabot's Docker";
  const stop = `docker${context ? ` --context ${context}` : ''} stop ${one ? which : '<each>'}${context ? '' : `, with the DOCKER_HOST Hatchabot's .env sets, if it sets one`}`;
  return `Held: its volume is on ${docker} now, but ${one ? `a container that is not Hatchabot's (${which}) can` : `containers that are not Hatchabot's (${which}) can`} still write into it, so a copy into it may not have finished: it is let go once ${one ? 'that container has' : 'they have'} stopped. If ${one ? 'it is' : 'they are'} no copy, stop ${one ? 'it' : 'them'} (${stop}).`;
}

/** The reason a held agent shows: the hold's words, and beside them its last setup's own error when that failed (review 1 #2). */
export function heldReason(hold: Pick<DockerHold, 'context' | 'alone' | 'volume' | 'setupError' | 'copying' | 'copyingContext'>): string {
  return hold.setupError ? `${holdWords(hold)} Its last setup had failed: ${hold.setupError}` : holdWords(hold);
}

/**
 * Its last setup's own error, when the newest of its setups and runs is a
 * failed setup (`provision.failed`): nothing has run since. Undefined when it
 * ran after (`runtime.healthy`, `runtime.ready`, `runtime.rebuilt`) or never
 * failed a setup.
 */
function lastSetupError(store: Pick<Store, 'listEvents'>, agentId: string): string | undefined {
  const [last] = store.listEvents([agentId], 1, { eventLike: ['provision.failed', 'runtime.healthy', 'runtime.ready', 'runtime.rebuilt'] });
  const reason = last?.event === 'provision.failed' ? last.detail?.reason : undefined;
  return typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 400) : undefined;
}

/** The hold kept for this agent, or undefined. One that cannot be read is a hold all the same, naming no context. */
export function dockerHoldOf(store: Pick<Store, 'agentHold'>, agentId: string): DockerHold | undefined {
  const raw = store.agentHold(agentId, DOCKER_HOLD);
  return raw === undefined ? undefined : readHold(raw);
}

function readHold(raw: string): DockerHold {
  try {
    const v = JSON.parse(raw) as Partial<DockerHold> | null;
    if (v && typeof v === 'object' && typeof v.was === 'string') {
      const text = (k: 'volume' | 'setupError' | 'priorFailure') => (typeof v[k] === 'string' && v[k] ? { [k]: v[k] } : {});
      const copying = Array.isArray(v.copying) ? v.copying.filter((n): n is string => typeof n === 'string' && !!n).slice(0, 5) : [];
      return { was: v.was, at: String(v.at ?? ''), ...(typeof v.context === 'string' ? { context: v.context } : {}), ...(v.here === true ? { here: true as const } : {}), ...(v.alone === true ? { alone: true as const } : {}),
        ...text('volume'), ...text('setupError'), ...text('priorFailure'), ...(copying.length ? { copying, ...(typeof v.copyingContext === 'string' && v.copyingContext ? { copyingContext: v.copyingContext } : {}) } : {}) };
    }
  } catch { /* a hold all the same */ }
  return { was: 'STOPPED', at: '' };
}

/** Why a Retry, Start, Rebuild or Restore of this agent is refused now, or undefined. Not once its owner chose "Rebuild here, empty". */
export function dockerHoldRefusal(store: Pick<Store, 'agentHold'>, agentId: string): string | undefined {
  const hold = dockerHoldOf(store, agentId);
  return hold && !hold.here ? holdWords(hold) : undefined;
}

/**
 * A wake asked of a held agent: the hold's words, or, once its owner chose
 * "Rebuild here, empty" and no rebuild has made its volume yet, that there is
 * nothing here to wake (HB-1733 review 2): `wakeAgent` wakes no held agent, so
 * the wake was answered as done and did nothing.
 */
export function wakeRefusal(store: Pick<Store, 'agentHold'>, agentId: string): string | undefined {
  const hold = dockerHoldOf(store, agentId);
  if (!hold) return undefined;
  return hold.here ? '"Rebuild here, empty" was chosen for it, and no rebuild has made its volume here yet, so there is nothing here to wake: choose Rebuild.' : holdWords(hold);
}

/** How an agent is held: by itself (its own volume not there, HB-1739), with its volume for the copy its words name. */
export interface HoldHow {
  alone?: boolean;
  copy?: Pick<DockerHold, 'volume'>;
}

/**
 * Hold this agent, as the sweep listed it, or show the hold it has again (a
 * step that did not know of it, such as an older release's reconcile, may
 * have changed its state). Its state is kept with the hold, the first time,
 * and its last setup's own error when that setup failed (review 1 #2).
 * Held only while it is still the agent listed, on this machine with the same
 * runtime: one moved to a runner, or back from one, while the Docker was asked
 * is not (review 1 #4). One in the middle of a setup, a rebuild or another
 * long operation keeps its state: that operation's own end judges it, and its
 * provision is refused. One parked on a human step keeps it too. True when it
 * was held now. `alone`: held by itself, its own volume not there (HB-1739).
 * A hold kept from while the Docker had none of the agents is held by itself
 * from then on, with its words, once others' volumes are there and it is not
 * busy (review 1 #4): "has none of this machine's agents" was no longer so,
 * and its move would strand those that are back.
 */
export function holdOnDocker(store: DockerHoldStore, listed: Pick<Agent, 'id' | 'hostId' | 'runtimeRef'>, context: string | undefined, how: HoldHow = {}): boolean {
  const agentId = listed.id;
  return store.transact(() => {
    const now = store.getAgent(agentId);
    if (!now || now.state === 'DELETED' || now.state === 'DELETING') return false;
    if (now.hostId !== listed.hostId || now.runtimeRef !== listed.runtimeRef || !now.runtimeRef) return false;
    const host = store.getHost(now.hostId);
    if (!host || !isThisMachine(host)) return false;
    const raw = store.agentHold(agentId, DOCKER_HOLD);
    const kept = raw === undefined ? undefined : readHold(raw);
    const showable = !isBusy(agentId) && !store.activeOperationFor(agentId);
    let hold: DockerHold;
    if (!kept) {
      const setupError = lastSetupError(store, agentId);
      hold = { was: now.state,
        ...(now.state === 'FAILED' && now.stateReason ? { priorFailure: now.stateReason } : {}),
        at: new Date().toISOString(), ...(context ? { context } : {}), ...(how.alone ? { alone: true as const, ...how.copy } : {}), ...(setupError ? { setupError } : {}) };
      store.setAgentHold(agentId, DOCKER_HOLD, JSON.stringify(hold));
    } else if (how.alone && !kept.alone && !kept.here && showable) {
      const { copying: _gone, copyingContext: _was, ...rest } = kept;
      hold = { ...rest, alone: true, ...how.copy };
      if (!store.replaceAgentHold(agentId, DOCKER_HOLD, raw!, JSON.stringify(hold))) return false;
    } else if (kept.copying) {
      // Its volume is not there (again): no copy into it is under way here, and its words say so no more.
      const { copying: _gone, copyingContext: _was, ...rest } = kept;
      hold = rest;
      if (!store.replaceAgentHold(agentId, DOCKER_HOLD, raw!, JSON.stringify(hold))) return false;
    } else hold = kept;
    if (!hold.here && showable) showHeld(store, now, heldReason(hold));
    return !kept;
  }, 'immediate');
}

/** The held state on the page: stopped or failed, with the hold's words for its reason. An archived agent stays archived. */
function showHeld(store: DockerHoldStore, now: Agent, words: string): void {
  if (now.stateReason === words) return;
  if (now.state === 'RUNNING' || now.state === 'STOPPED') store.markNotStarted(now.id, words);
  else if (now.state === 'FAILED' || now.state === 'REBUILDING' || (now.state === 'PROVISIONING' && !now.pendingAction)) store.setAgentState(now.id, 'FAILED', words);
}

/**
 * Let the hold go: the Docker has the agent's volume now, or the agent is no
 * longer this machine's. Its state is put back where the hold's words still
 * show: stopped with no reason (reconcile then marks it running, stopped or
 * missing by its container), or failed with its earlier reason. A missing runtime’s Retry
 * makes its container on that volume. One whose state changed since is left
 * as it is. False when another let it go first.
 */
export function releaseDockerHold(store: DockerHoldStore, agentId: string): boolean {
  return store.transact(() => {
    const raw = store.agentHold(agentId, DOCKER_HOLD);
    if (raw === undefined) return false;
    const hold = readHold(raw);
    if (!store.clearAgentHold(agentId, DOCKER_HOLD, raw)) return false;
    const now = store.getAgent(agentId);
    if (!now || now.stateReason !== heldReason(hold)) return true;
    if (now.state === 'STOPPED') store.setAgentState(agentId, 'STOPPED');
    else if (now.state === 'FAILED') store.setAgentState(agentId, 'FAILED', hold.priorFailure ?? RUNTIME_MISSING_REASON);
    return true;
  }, 'immediate');
}

/** Its owner's "Rebuild here, empty": the hold stays, marked, until a setup or rebuild has made its volume (`volumeMade`), and each goes on meanwhile. False when it is not held. */
export function allowEmptyHere(store: Pick<Store, 'agentHold' | 'replaceAgentHold'>, agentId: string): boolean {
  const raw = store.agentHold(agentId, DOCKER_HOLD);
  if (raw === undefined) return false;
  const hold = readHold(raw);
  return hold.here ? true : store.replaceAgentHold(agentId, DOCKER_HOLD, raw, JSON.stringify({ ...hold, here: true }));
}

/**
 * A held agent whose volume is there now, kept while containers that are not
 * Hatchabot's can still write into it (`copyUnderWay`): their names go on the
 * hold, so its reason and every refusal name them (S14 review 1 #2), with
 * the context Hatchabot is on now, which they are on (S14 review 2 #1), and
 * its reason is shown again with them. The hold as it is now, or undefined
 * when it was let go meanwhile.
 */
export function noteCopying(store: DockerHoldStore, agentId: string, others: string[], context: string | undefined): DockerHold | undefined {
  return store.transact(() => {
    const raw = store.agentHold(agentId, DOCKER_HOLD);
    if (raw === undefined) return undefined;
    const kept = readHold(raw);
    const copying = others.slice(0, 5);
    let hold = kept;
    if ((kept.copying ?? []).join('\n') !== copying.join('\n') || kept.copyingContext !== context) {
      const { copyingContext: _was, ...rest } = kept;
      hold = { ...rest, copying, ...(context ? { copyingContext: context } : {}) };
      if (!store.replaceAgentHold(agentId, DOCKER_HOLD, raw, JSON.stringify(hold))) return dockerHoldOf(store, agentId);
    }
    const now = store.getAgent(agentId);
    if (now && !hold.here && !isBusy(agentId) && !store.activeOperationFor(agentId)) showHeld(store, now, heldReason(hold));
    return hold;
  }, 'immediate');
}

/** Why a setup or a rebuild must not make this agent's volume now: its words, and which refusal it is (for its event). */
export interface HoldLeft {
  words: string;
  /** Held while the Docker has none of the agents; held by itself, its volume not there (HB-1739); or the Docker did not answer whether it is. */
  why: 'docker' | 'volume' | 'unanswered';
}

/**
 * At a setup's or a rebuild's provision, under the agent's reservation: the
 * hold's words when it is held and its volume is still not on this Docker,
 * so nothing is made; undefined when it may go on. A hold its owner chose
 * "Rebuild here, empty" for goes on, and is kept until the volume is made
 * (`volumeMade`): let go before, a sweep in the setup's bot step held it
 * again, without the choice, and the provision was refused (review 1 #3).
 * One whose volume is there now (a restore put it back, the move came) is let
 * go as reconcile would. A Docker that does not answer keeps it held. One
 * not held is not asked: that is `volumeHoldLeft`, at the start of the run.
 */
export async function dockerHoldLeft(store: DockerHoldStore, provider: Pick<RuntimeProvider, 'volumesThere' | 'othersOnVolume' | 'dockerContext'>, agentId: string): Promise<HoldLeft | undefined> {
  const raw = store.agentHold(agentId, DOCKER_HOLD);
  if (raw === undefined) return undefined;
  const hold = readHold(raw);
  if (hold.here) return undefined;
  const ref = store.getAgent(agentId)?.runtimeRef;
  const there = ref ? await provider.volumesThere([ref]).then((s) => s.has(ref), () => false) : false;
  // There, but a copy into it may still be under way: kept, nothing made, and its words name who writes (HB-1743).
  const kept = there ? await copyUnderWay(provider, ref!) : undefined;
  if (there && !kept) {
    releaseDockerHold(store, agentId);
    return undefined;
  }
  const now = kept && 'others' in kept ? noteCopying(store, agentId, kept.others, provider.dockerContext()) ?? hold : hold;
  return { words: heldReason(now), why: hold.alone ? 'volume' : 'docker' };
}

/** Why a held agent whose volume is there now stays held: containers that are not Hatchabot's have it mounted, or Docker did not say. */
export type CopyUnderWay = { others: string[] } | { unanswered: string };

/**
 * Whether a held agent whose volume is there now must stay held (HB-1743):
 * while a container that is not Hatchabot's can still write into that volume
 * (running, paused, restarting, or made and not started, with it mounted
 * read-write: an exited one, or a read-only mount, cannot, and kept for
 * those the hold stayed for good, S14 review 1 #2). That is a copy into it
 * made by hand while Hatchabot runs, which
 * its words and its playbook entry say to make with Hatchabot stopped: the
 * volume is there from the copy's first byte, and let go then, its page
 * offered Retry and a setup waiting on its bot with its answer in was queued
 * at once (`setupWaits`), seeding and starting on a half-copied volume (the
 * provider's own writer check sees only Hatchabot's one-shots). Kept until
 * that container has stopped, as a copy's does when it ends; its names go on
 * the hold (`noteCopying`), so its reason and refusals give them. A
 * Docker that does not say keeps it too: nothing is decided. Asked by
 * reconcile's sweep and by the provision's guard (`dockerHoldLeft`) only for
 * a held agent whose volume they found there: one `docker ps`, at the pass
 * that would let it go. Undefined: it may go.
 */
export async function copyUnderWay(provider: Pick<RuntimeProvider, 'othersOnVolume'>, runtimeRef: string): Promise<CopyUnderWay | undefined> {
  try {
    const others = await provider.othersOnVolume(runtimeRef);
    return others.length ? { others: others.slice(0, 5) } : undefined;
  } catch (err) {
    return { unanswered: String((err as Error)?.message ?? err).slice(0, 200) };
  }
}

/**
 * At the start of a setup, a rebuild or a restore's second provision, under
 * the agent's reservation (HB-1739): `dockerHoldLeft` for one held; for one
 * not held that had a volume, one ask of this Docker whether it is there.
 * Not there, it is held by itself (`holdVolumeGone`) and refused with its
 * words, so a Retry, a rebuild (the owner's, a start's, a wake's, the rebuild
 * policy's), the boot's resumed setup or a restore from the archive makes no
 * empty volume under its name: reconcile's sweep finds it only at its next
 * pass. A Docker that does not answer decides nothing: refused, nothing made,
 * not held. A first setup (no runtime yet, or its purge marked:
 * `SETUP_PURGED`) and an agent on a runner are never asked. One docker call
 * a run; the provision's own guard after (`dockerHoldLeft`) asks only when a
 * sweep has held it meanwhile.
 */
export async function volumeHoldLeft(store: DockerHoldStore, provider: HoldProvider, agentId: string): Promise<HoldLeft | undefined> {
  if (store.agentHold(agentId, DOCKER_HOLD) !== undefined) return dockerHoldLeft(store, provider, agentId);
  const a = hadVolumeHere(store, agentId);
  if (!a) return undefined;
  let there: boolean;
  try {
    there = (await provider.volumesThere([a.runtimeRef])).has(a.runtimeRef);
  } catch {
    return { words: volumesUnansweredWords(provider.dockerContext()), why: 'unanswered' };
  }
  if (there) return undefined;
  return { words: heldReason(holdVolumeGone(store, a, provider)), why: 'volume' };
}

/** What a hold asks of the agent's provider: whether its volume is there, and the context and volume its words name. */
export type HoldProvider = Pick<RuntimeProvider, 'volumesThere' | 'othersOnVolume' | 'dockerContext' | 'volumeName'>;

/** Its volume's name, for the copy an agent held by itself is told of (review 1 #3). */
export function copyOf(provider: Pick<RuntimeProvider, 'volumeName'>, a: Pick<Agent, 'runtimeRef'>): Pick<DockerHold, 'volume'> {
  return a.runtimeRef ? { volume: provider.volumeName(a.runtimeRef) } : {};
}

/** This machine's agent that had a volume: a runtime, not deleted, and no failed first setup's purge marked. */
function hadVolumeHere(store: DockerHoldStore, agentId: string): (Agent & { runtimeRef: string }) | undefined {
  const a = store.getAgent(agentId);
  if (!a?.runtimeRef || a.state === 'DELETED' || a.state === 'DELETING') return undefined;
  if (store.agentHold(agentId, SETUP_PURGED) !== undefined) return undefined;
  const host = store.getHost(a.hostId);
  return host && isThisMachine(host) ? a as Agent & { runtimeRef: string } : undefined;
}

/**
 * Its volume was found not to be on this Docker while it had one (a setup's
 * or a rebuild's first look, a restore that found nothing to copy): held by
 * itself, so its page offers "Rebuild here, empty" and every way to a volume
 * waits (HB-1739). The words it is refused with, its hold's when it has one.
 */
export function holdVolumeGone(store: DockerHoldStore, listed: Pick<Agent, 'id' | 'hostId' | 'runtimeRef'>, provider: Pick<RuntimeProvider, 'dockerContext' | 'volumeName'>): Pick<DockerHold, 'context' | 'alone' | 'volume' | 'setupError'> {
  const context = provider.dockerContext(), copy = copyOf(provider, listed);
  holdOnDocker(store, listed, context, { alone: true, copy });
  return dockerHoldOf(store, listed.id) ?? { alone: true, ...(context ? { context } : {}), ...copy };
}

/**
 * A restore that found this agent's volume gone, while the Docker answered
 * (HB-1739): its hold's words, held by itself now if it had a volume here;
 * undefined for a first setup's purge, a runner's agent, or one whose owner
 * chose "Rebuild here, empty", whose Retry or Rebuild makes the volume.
 */
export function volumeFoundGone(store: DockerHoldStore, provider: Pick<RuntimeProvider, 'dockerContext' | 'volumeName'>, agentId: string): string | undefined {
  // "Rebuild here, empty" chosen: its Retry or Rebuild goes on, and makes the volume.
  const hold = dockerHoldOf(store, agentId);
  if (hold) return hold.here ? undefined : holdWords(hold);
  const a = hadVolumeHere(store, agentId);
  return a ? holdWords(holdVolumeGone(store, a, provider)) : undefined;
}

/**
 * How many of an agent's events the store keeps (`recordEvent`'s `keep`, in
 * src/store/store.ts): a trail this long may have lost its oldest, so it says
 * nothing for sure (test/dockerHold.test.ts holds the two to one number).
 */
export const EVENTS_KEPT = 200;

/**
 * Events in an agent's trail that say it ran, or that data came to it, at
 * some time: one that has any is not taken for a first setup that failed
 * (`markFailedFirstSetups`). Each setup or rebuild that reached running logs
 * `runtime.ready` or `runtime.healthy`; a rebuild, a restore, an import, a
 * move, an archive, a snapshot, a chat or a console session each log their
 * own, and a reconcile that found its container, or held it, its own.
 */
const RAN_OR_GOT_DATA: readonly string[] = [
  'runtime.healthy', 'runtime.ready', 'runtime.rebuilt', 'runtime.syncing', 'runtime.settling', 'runtime.self_restarted',
  'reconcile.marked_running', 'reconcile.marked_stopped', 'reconcile.unhealthy', 'reconcile.runtime_error', 'reconcile.runtime_missing',
  'reconcile.interrupted', 'reconcile.docker_held', 'reconcile.volume_held', 'reconcile.docker_released',
  'agent.imported', 'agent.moved', 'agent.archiving', 'agent.archived', 'archive.undone', 'agent.restored', 'agent.hibernated', 'agent.woken',
  'agent.exported', 'agent.adopted_workspace', 'agent.derived', 'template.imported', 'memory.checkpointed', 'memory.reindexed',
];
const RAN_OR_GOT_DATA_KINDS: readonly string[] = ['rebuild.', 'rebuild_hook.', 'restore.', 'import.', 'move.', 'snapshot.', 'chat.', 'console.', 'hibernate.', 'agent.clone'];

/**
 * A setup cut off before its gateway answered, which is no run (review 2
 * #2): reconcile's missing runtime of a PROVISIONING agent, or its
 * interrupted setup (no `was`, or `was: 'PROVISIONING'`; a rebuild's carries
 * `REBUILDING`). Taken so only in a trail with no event of a run.
 */
function setupCutOff(e: { event: string; detail?: Record<string, unknown> }): boolean {
  const was = e.detail?.was;
  if (e.event === 'reconcile.runtime_missing') return was === 'PROVISIONING';
  return e.event === 'reconcile.interrupted' && (was === undefined || was === 'PROVISIONING');
}

/**
 * At each start, before the boot's reconcile (HB-1739 review 1 #2): marks
 * `SETUP_PURGED` on each agent whose first setup failed before this release
 * wrote that mark, so its Retry is a first setup again and not held as one
 * whose volume is elsewhere. Only where the trail shows it, and nothing
 * uncertain: FAILED, or a Retry parked on its bot (PROVISIONING with a human
 * step, not busy, no operation under way; review 2 #2), with a runtime, on
 * this machine; no hold and no mark
 * yet; its whole trail kept (fewer events than the store keeps); a
 * `provision.failed` in it, and nothing that says it ran or got data
 * (`RAN_OR_GOT_DATA`, a setup cut off before it came up aside:
 * `setupCutOff`), nor an operation other than a setup. A wrong mark
 * would give it the empty Retry the hold prevents, so the rest stay as they
 * are: held at a Retry, "Rebuild here, empty" the way on. One marked whose
 * volume is there loses the mark at the next sweep. No docker call; doing it
 * again changes nothing. The ids marked.
 */
export function markFailedFirstSetups(
  store: Pick<Store, 'listAllActiveAgents' | 'getHost' | 'agentHold' | 'setAgentHold' | 'listEvents' | 'listOperations' | 'activeOperationFor' | 'transact'>,
  log: (event: string, detail: Record<string, unknown>) => void = () => {},
): string[] {
  const marked: string[] = [];
  for (const a of store.listAllActiveAgents()) {
    const parked = a.state === 'PROVISIONING' && !!a.pendingAction && !isBusy(a.id) && !store.activeOperationFor(a.id);
    if ((a.state !== 'FAILED' && !parked) || !a.runtimeRef) continue;
    const host = store.getHost(a.hostId);
    if (!host || !isThisMachine(host)) continue;
    if (store.agentHold(a.id, DOCKER_HOLD) !== undefined || store.agentHold(a.id, SETUP_PURGED) !== undefined) continue;
    const trail = store.listEvents([a.id], EVENTS_KEPT);
    if (trail.length >= EVENTS_KEPT) continue;
    if (!trail.some((e) => e.event === 'provision.failed')) continue;
    if (trail.some((e) => !setupCutOff(e) && (RAN_OR_GOT_DATA.includes(e.event) || RAN_OR_GOT_DATA_KINDS.some((k) => e.event.startsWith(k))))) continue;
    if (store.listOperations([a.id], EVENTS_KEPT).some((o) => o.kind !== 'provision')) continue;
    const wrote = store.transact(() => {
      if (store.agentHold(a.id, SETUP_PURGED) !== undefined || store.agentHold(a.id, DOCKER_HOLD) !== undefined) return false;
      store.setAgentHold(a.id, SETUP_PURGED, new Date().toISOString());
      return true;
    }, 'immediate');
    if (!wrote) continue;
    marked.push(a.id);
    log('setup.purge_marked', { agentId: a.id });
  }
  return marked;
}

/**
 * A provision has made (or found) the agent's volume on this Docker: a hold
 * its owner chose "Rebuild here, empty" for goes, and so does the mark of a
 * first setup's purge. Called as `provider.provision` returns, by a setup, a
 * rebuild and a reapply.
 */
export function volumeMade(store: Pick<Store, 'agentHold' | 'clearAgentHold'>, agentId: string): void {
  const raw = store.agentHold(agentId, DOCKER_HOLD);
  if (raw !== undefined && readHold(raw).here) store.clearAgentHold(agentId, DOCKER_HOLD, raw);
  store.clearAgentHold(agentId, SETUP_PURGED);
}

/**
 * Whether a downloaded copy (`a copy was downloaded`) or its container on
 * its other Docker (`held`) may answer on an archived agent's Discord and
 * Slack bots, as the archive's stop judged it (its `stopped` step's
 * `othersElsewhere`), or neither (false). A finish after a restart parks
 * them as the stop said, whatever the hold has become since (HB-1766 review
 * 1 #3); undefined in an archive an older release began: judged again.
 */
export type OthersElsewhere = 'a copy was downloaded' | 'held' | false;

/** A copy was downloaded while it stood stopped: its bot may be answering there. */
export const copyElsewhere = (agent: { exportedAt?: string; state: string }): boolean => !!agent.exportedAt && agent.state !== 'RUNNING';

/**
 * A copy to run elsewhere, a move's too, was made at `at`, with its Telegram
 * bot in it or without (HB-2132). A shared house bot goes only with a copy
 * the machine's owner makes (transfer.ts `mayCopyBot`): left out of a
 * member's, it was still given up here, its token deleted, as if the copy had
 * it. So the times of the copies without it are kept. One not among them, an
 * older release's or any that took the bot, counts as having it, and so does
 * a later one without it: what the earlier one took may be answering still.
 */
export function noteCopy(store: Pick<Store, 'agentHold' | 'getAgent' | 'setAgentExportedAt' | 'setAgentHold'>, agentId: string, at: string, tookBot: boolean): void {
  const before = store.getAgent(agentId)?.exportedAt;
  store.setAgentExportedAt(agentId, at);
  if (tookBot || (before && !withoutBot(store, agentId, before))) return;
  store.setAgentHold(agentId, 'copy-without-bot', before ? `${before} ${at}` : at);
}
const withoutBot = (store: Pick<Store, 'agentHold'>, agentId: string, at: string): boolean => (store.agentHold(agentId, 'copy-without-bot') ?? '').split(' ').includes(at);

/** Its bot was left to its copies as it was taken off the agent (HB-2200): the next one it is given is with none of them. */
export function noteBotLeft(store: Pick<Store, 'setAgentHold'>, agent: { id: string; exportedAt?: string }): void {
  if (agent.exportedAt) store.setAgentHold(agent.id, 'copy-without-bot', agent.exportedAt);
}

/** No copy made since it last ran, nor the move it left by, took its Telegram bot (`noteCopy`): the bot is still this machine's to give to another agent. */
export const botStayed = (store: Pick<Store, 'agentHold'>, agent: { id: string; exportedAt?: string }): boolean => !!agent.exportedAt && withoutBot(store, agent.id, agent.exportedAt);

/**
 * Its bot may still be answering from the other Docker: an agent held there,
 * whose container on the Docker that has its volume comes back at that
 * Docker's start and polls its bot. Archive and Delete do not give such a
 * bot to the pool, as for a downloaded copy (channels/leaveBot.ts `leaveBotToCopy`),
 * or the next agent here would poll it too (review 1 #5). Not once its owner
 * chose "Rebuild here, empty" (HB-1741): that choice was asked with the
 * words to stop its container on the other Docker first, and its rebuild
 * would have this machine poll the bot from then on; kept out of the pool,
 * an archive or a delete before that rebuild lost the bot for good.
 */
export function botMayAnswerElsewhere(store: Pick<Store, 'agentHold'>, agentId: string): boolean {
  const hold = dockerHoldOf(store, agentId);
  return !!hold && !hold.here;
}

/**
 * What may be answering on the agent's Telegram bot elsewhere, so that the
 * bot is not given to the next agent here as it leaves this one: its
 * container on its other Docker, or a downloaded copy that took the bot.
 * Asked before the agent is stopped for it: one that runs here has it.
 */
export const botElsewhere = (store: Pick<Store, 'agentHold'>, agent: { id: string; exportedAt?: string; state: string }): OthersElsewhere =>
  botMayAnswerElsewhere(store, agent.id) ? 'held' : copyElsewhere(agent) && !botStayed(store, agent) ? 'a copy was downloaded' : false;

/** The error a setup or a rebuild refused by the hold throws, with its words. */
export class DockerHeldError extends Error {
  readonly userMessage: string;
  constructor(words: string) {
    super(words);
    this.name = 'DockerHeldError';
    this.userMessage = words;
  }
}

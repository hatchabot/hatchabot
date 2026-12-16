import type { Agent, AIProfile } from '../../domain/types.js';
import type { RuntimeProvider } from '../../providers/provider.js';
import type { AiSourceStore } from '../../store/aiSourceStore.js';
import type { Store } from '../../store/store.js';
import { sixAtATime } from '../../util/queues.js';
import { agentWorkRefusal } from '../coordination/agentWork.js';
import { runtimeRemadeSince } from '../coordination/operations.js';
import { MACHINE_GONE, IMAGE_UNANSWERED, imageMovedOn, keepJudgedImage, keepModelJudgedImage } from '../coordination/judgedImage.js';
import { machineLoginOnly, modelOverrideProblem, type ModelApplied } from '../../domain/sourceRules.js';
import { effectiveModel } from '../../domain/modelRefs.js';
import { openclawAtLeast } from '../../openclaw/modelCompatibility.js';
import { foldDatedIds, modelLandsOn, type RuntimeRead } from '../../domain/modelOptions.js';
import { runtimeModels } from './runtimeModels.js';
import { localModelListed } from './warmModels.js';

/**
 * The AI sources service (HB-0808): an
 * AI source (an "AI profile" in code) is a Claude plan via a setup token, an
 * API key, or a local model server. This holds the rules its routes follow
 * when agents move onto a source, when a source's default model changes for
 * the agents on it, and what a source can switch between:
 *
 *  - `switchAgentToSource`: one agent moved onto a source, under a hold on it
 *    (the bulk switches: migrate-agents, adopt-agents);
 *  - `applyDefaultModel`: a new default, with the caller's ticked agents
 *    following it and the rest held on what they run;
 *  - `availableModels`: the models a source's agents could switch between.
 *
 * It keeps no state of its own. The holds on a source are the agent settings
 * service's (`sourceHolds`, which a class change takes too), and a recovery
 * chained after a switch's rebuild is the Recover context feature's, handed
 * in as `recoverAfterRebuild`. So it has no timers, and nothing to stop.
 *
 * Built once per process (`registerRoutes` in src/api/routes.ts) and handed
 * to the routes on the shared context (`ctx.sources`). Nothing here knows
 * about HTTP: a route reads its request, asks this, and words the answer.
 * A model change goes in the ledger through a function the route hands in.
 */
export interface AiSources {
  /**
   * Move ONE agent onto `target`: write the source (dropping a model pin the
   * new source lacks, detaching a drifted class), and optionally rebuild with a
   * checkpoint first and/or a transcript recovery chained after the rebuild.
   * Shared by the owner-scoped adopt-agents and the host-owner migrate.
   * Under a hold on the source it goes to, from its first look until it is
   * written, when it is not on it already: its delete is refused meanwhile
   * (HB-0570). What it did is counted in `tally`; a class it leaves takes its
   * memory limits with it, collected in `limits` (limitsSaid).
   */
  switchAgentToSource(listed: Agent, target: AIProfile, opts: SwitchOpts, tally: SwitchTally, limits: Array<Promise<KeptLine | undefined>>): Promise<void>;
  /** Read a machine-wide migration input or report under the authority of the same snapshot. */
  withMigrationSource<T>(ownerId: string, sourceId: string, read: (source: AIProfile) => T): { value: T } | { denied: 'machine' | 'source' };
  /** Project a finished owner batch (per-agent steps) or machine-wide migration (one tally). */
  switchReport(ownerId: string, steps: Map<string, SwitchTally> | SwitchTally, limits: (KeptLine | undefined)[]): SwitchReport;
  /**
   * Change the default model with EXPLICIT control over which of the caller's
   * existing agents adopt it: the ticked ones (`apply`) follow it, every other
   * agent of theirs on this source is pinned to what it runs today. Refused,
   * with nothing written, when the list would then hold more than a source
   * does (SOURCE_MODELS_MAX), the models kept for held agents among them.
   */
  applyDefaultModel(profile: AIProfile, ownerId: string, change: DefaultModelChange, ledger: Ledger): Promise<DefaultModelApplied>;
  /** What models this source could switch between (the caller's agents on it are asked, for Anthropic). */
  availableModels(profile: AIProfile, ownerId: string): Promise<AvailableModels>;
}

/**
 * What lifecycle's parts answer, by their shapes (HB-1620): the limits an
 * agent's container kept (lifecycle/memoryLimits.ts, `Kept`), and a class
 * taken off a drifted agent, with its limits' turn (lifecycle/classChanges.ts,
 * `Detach`).
 */
type Kept = { memoryPending?: string; why?: string };
type Detach = { detached: boolean | 'pending'; limits?: Promise<Kept> };

/** What the service needs from the process it runs in. Functions only, so a test hands it fakes. */
export interface AiSourcesDeps {
  store: Pick<Store, 'isMachineOwner' | 'getAgent' | 'getHost' | 'activeOperationFor' | 'transact' | 'afterCommit' | 'setAgentAIProfile' | 'setAgentModel'
    | 'listAgents' | 'modelGeneration' | 'listAllActiveAgents' | 'getAIProfile' | 'clearStaleAgentModels' | 'listOperations' | 'setAgentHold' | 'clearAgentHold'>
    & { aiSources: Pick<AiSourceStore, 'setAIProfileModel' | 'setAIProfileModels'> };
  /** An agent's timeline: another account's agent held on its model is told why there (HB-1577). */
  trace?: (agentId?: string) => (event: string, detail: Record<string, unknown>) => void;
  /** A stored secret by its reference (an OpenAI or Google key, to list its models). */
  secretOf: (ref: string) => Promise<string>;
  /** The runtime provider of a host (this machine, or a runner). Throws on an unknown host. */
  providerFor: (hostId: string) => RuntimeProvider;
  /** Deleted or being deleted: nothing more is stored for it. */
  agentGone: (id: string) => boolean;
  /**
   * The agent settings service's model checks and writes
   * (lifecycle/modelRuntime.ts, `ModelRuntime`), by their signatures: the
   * lifecycle parts are handed in where the services are built, so this
   * folder imports none of lifecycle (HB-1620).
   */
  models: {
    sourceSwitchRuntime(a: Agent, target: AIProfile, image?: string | null): Promise<{ dropPin?: boolean; problem?: string; unanswered?: true; read?: RuntimeRead }>;
    subscriptionRuntimeCheck(agent: Agent, profile: AIProfile, model: string | null | undefined, rebuildOn?: string | null, runs?: string): Promise<{ problem?: string; read?: RuntimeRead }>;
    applyModelToRuntime(agentId: string): Promise<ModelApplied>;
    askToApply(agentId: string): void;
    pushModelList(profileId: string): Promise<void>;
  };
  /** Take the class off an agent that no longer runs what it sets (lifecycle/classChanges.ts). */
  detachClassIfDrifted: (agentId: string) => Detach;
  /** A hold on the source a switch goes to (lifecycle/sourceHolds.ts, `SourceHolds`). */
  withSourceHold: <T>(id: string | undefined, fn: () => Promise<T>) => Promise<T>;
  /**
   * Queue a rebuild in the background; false when none was queued (the setup
   * and rebuild queue). `recoverOn`: the recovery chained after it, kept with
   * the rebuild's record, so a restart before it runs does not lose it (HB-0832).
   * `judgedImage`: the image the switch's check judged (the tag and the id it
   * named), read again before the rebuild's render (rebuild.ts, HB-1763).
   */
  kickRebuild: (agentId: string, opts: { checkpoint: boolean; recoverOn?: string; judgedImage?: { image: string | null; imageId?: string } }) => boolean;
  /** Keep a change for the agent's next start or wake, which is then a rebuild. */
  oweRebuild: (agentId: string) => unknown;
  /**
   * Recover the agent's conversation once the rebuild just queued for it is
   * done, on its new source (Recover context's turn, reserved now). Best-effort.
   */
  recoverAfterRebuild: (agentId: string) => void;
}

/** What a bulk switch asks of each agent. */
export type SwitchOpts = { requesterId?: string; rebuild?: boolean; checkpoint?: boolean; recoverAfter?: boolean };
/** What a bulk switch did, counted as it goes; the answer the routes send. */
type SwitchSkip = { name: string; reason: string | (() => string) };
export const switchSkips = (skips: SwitchSkip[]) => skips.map(({ name, reason }) => ({
  name, reason: typeof reason === 'string' ? reason : reason(),
}));
export type SwitchTally = { switched: number; rebuilding: number; atNextStart: number; notRecovered: number; classDetached: number; classDetachPending?: number; imageChecks?: Array<{ name: string; reason: string }>; skipped: SwitchSkip[] };
export const emptySwitchTally = (): SwitchTally => ({ switched: 0, rebuilding: 0, atNextStart: 0, notRecovered: 0, classDetached: 0, skipped: [] });

/** Project the completed steps together, after even the last container's limit update. */
function ownedSwitchTally(owns: (id: string) => boolean, steps: Map<string, SwitchTally>): SwitchTally {
  const total = emptySwitchTally();
  for (const [id, step] of steps) {
    if (!owns(id)) continue;
    for (const key of ['switched', 'rebuilding', 'atNextStart', 'notRecovered', 'classDetached'] as const) total[key] += step[key];
    if (step.classDetachPending) total.classDetachPending = (total.classDetachPending ?? 0) + step.classDetachPending;
    if (step.imageChecks) (total.imageChecks ??= []).push(...step.imageChecks);
    total.skipped.push(...step.skipped);
  }
  return total;
}
/** Each agent whose model moved since `before` goes in the ledger, as `source` ('default-model', 'source-default'). */
export type Ledger = (source: string, before: Map<string, string | undefined>) => void;
/**
 * POST /v1/ai-profiles/:id/apply-default-model, as read. `modelsWas`: the
 * source's list as the editor read it, which `models` was edited from: what
 * another window changed in the list since stays changed (HB-1713).
 */
export type DefaultModelChange = { model: string; models?: string[]; modelsWas?: string[]; apply?: string[] };
export type DefaultModelApplied = {
  profile: Omit<AIProfile, 'secretRef'>;
  applied: number; held: number; live: number; staged: number; classDetached: number;
  classDetachPending?: number; volumeGone?: number; notSwitched?: Array<{ id: string; name: string; reason: string; why: NotSwitchedWhy }>;
  /**
   * Other accounts' agents kept on their model, and of them `othersUnchecked`: on the source only since the last round of
   * checks began, never checked (HB-1342); `othersRechecked`: their runtime changed while it was checked (HB-1763).
   */
  othersHeld?: number; othersUnchecked?: number; othersRechecked?: number;
  memoryPending?: string[]; limitsKept?: Array<{ name: string; why: string }>;
} | {
  /** The list, with the models kept for agents that stay on theirs, would hold more than a source does: nothing was written (HB-0907). */
  refused: 'menu-full'; error: string;
} | {
  /** The source was deleted while the runtime checks waited: nothing was written. */
  refused: 'gone'; error: string;
};
/**
 * Why one of the caller's agents was not switched: its runtime is too old for the new default, its model was changed
 * while this applied, or it joined the source too late to be checked (HB-1342); or its runtime changed while it was
 * checked (`recheck`: remade, its image moved, or its source's kind changed), so the check no longer says anything
 * about it, too old or not (HB-1763; filed under `runtime` before).
 */
export type NotSwitchedWhy = 'runtime' | 'changed' | 'late' | 'recheck';

/** How many times a new default's apply looks for agents that joined its source while its runtime checks waited, and checks them (HB-1342). */
const JOIN_ROUNDS = 3;

/** The most models a source's list holds, its default among them: what create and edit take (src/api/usage/aiSourceRoutes.ts) and the editor sends. */
export const SOURCE_MODELS_MAX = 16;

/**
 * A source's list as an editor sent it (`sent`), edited from the list it read
 * (`was`), merged three ways with the list as it is now (`now`): what the
 * editor added or took off is so, and what another window added to it or
 * took off since the editor read it stays so (HB-1713, Apply; HB-1763, Save).
 * In the order sent, then the other window's additions.
 */
export function mergeModelEdit(sent: readonly string[], was: readonly string[], now: readonly string[]): string[] {
  const takenOff = new Set(was.filter((m) => !now.includes(m)));
  return [...new Set([...sent, ...now.filter((m) => !was.includes(m))])].filter((m) => !takenOff.has(m));
}

/** How many of the caller's agents, and how many of other accounts', stay on a model a new default's list keeps. */
export type ModelHolders = ReadonlyMap<string, {
  mine: number;
  /** Of `mine`, those the caller could tick to follow the new default: not one ticked already and too old for it, nor one whose own choice made meanwhile stands. */
  tickable: number;
  others: number;
}>;

/**
 * Why a new default's list is too long, and what the caller can do to make
 * it fit (HB-0907): take off what they chose that no agent stays on, tick
 * more of their agents to follow the new default, or choose a model already
 * on the list as the default. A model another account's agent stays on is
 * that account's to free, never offered as the caller's to change.
 */
export function menuFullError(newDefault: string, chosen: readonly string[], holders: ModelHolders): string {
  const picked = new Set(chosen.filter((m) => m !== newDefault));
  const kept = [...holders.keys()].filter((m) => m !== newDefault && !picked.has(m));
  const theirs = kept.filter((m) => (holders.get(m)?.others ?? 0) > 0);
  const yours = kept.filter((m) => !theirs.includes(m));
  const agentsOn = (models: string[], whose: 'mine' | 'others') => models.reduce((n, m) => n + (holders.get(m)?.[whose] ?? 0), 0);
  const total = 1 + picked.size + kept.length;
  const over = total - SOURCE_MODELS_MAX;
  const and = (parts: string[]) => parts.length > 2 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts.join(' and ');

  const parts = ['the new default'];
  if (picked.size) parts.push(`${picked.size} you chose`);
  if (yours.length) {
    const one = agentsOn(yours, 'mine') === 1;
    parts.push(theirs.length
      ? `${yours.length} kept for ${one ? 'your agent that stays on its' : 'your agents that stay on theirs'}`
      : `${yours.length} kept for ${one ? 'an agent that stays on its' : 'agents that stay on theirs'}`);
  }
  if (theirs.length) parts.push(`${theirs.length} kept for ${agentsOn(theirs, 'others') === 1 ? "another account's agent" : "other accounts' agents"}`);

  // What the caller can free, cheapest first: a model they chose that no
  // agent stays on comes off the list; one only their own agents stay on,
  // agents that could follow the new default, goes once those are ticked
  // (and comes off the list too, when they chose it). A model another
  // account's agent stays on, or one of theirs too old to follow, stays.
  const byTicking = (m: string) => { const h = holders.get(m); return !!h && h.others === 0 && h.mine > 0 && h.tickable === h.mine; };
  let need = over;
  const take = (n: number) => { const t = Math.min(need, n); need -= t; return t; };
  const removed = take([...picked].filter((m) => !holders.has(m)).length);
  const ticked = take(kept.filter(byTicking).length);
  const tickedChosen = take([...picked].filter(byTicking).length);
  // A default already on the list takes no place of its own.
  const onList = need === 1;
  if (need > 1) {
    return theirs.length
      ? `This source's list would hold ${total} models: ${and(parts)}. A source holds ${SOURCE_MODELS_MAX}, and ${theirs.length} of these stay on it for other accounts' agents until those accounts move them to other models: ask them to, then save again.`
      : `This source's list would hold ${total} models: ${and(parts)}. A source holds ${SOURCE_MODELS_MAX}, and what is left stays on it for your agents too old to follow the new default: give them a newer runtime image first, then save again.`;
  }
  const steps: string[] = [];
  if (removed + tickedChosen) steps.push(`remove ${removed + tickedChosen} from Also switchable`);
  if (ticked + tickedChosen) steps.push(theirs.length ? 'tick more of your agents to follow the new default' : 'tick more agents to follow the new default');
  if (onList) steps.push('choose as the new default a model already on the list');
  return `This source's list would hold ${total} models: ${and(parts)}. A source holds ${SOURCE_MODELS_MAX}: ${and(steps)}, then save again.`;
}
export type AvailableModels = { models: string[]; error?: string; stale?: string[]; source?: 'runtime' | 'curated'; openclawVersion?: string };

/** One agent of a batch whose container kept its old limits, or nothing; never rejects. */
export type KeptLine = { id: string; name: string; why: string; line: string };
export const keptLine = (agent: Pick<Agent, 'id' | 'name'>, limits: Promise<Kept>): Promise<KeptLine | undefined> =>
  limits.then(r => r.memoryPending ? { id: agent.id, name: agent.name, why: r.why ?? 'not applied', line: `${agent.name}: ${r.memoryPending}` } : undefined, () => undefined);
type KeptLimits = Pick<Extract<DefaultModelApplied, { applied: number }>, 'limitsKept' | 'memoryPending'>;
type SwitchReport = Omit<SwitchTally, 'skipped'> & { skipped: ReturnType<typeof switchSkips> } & KeptLimits;
/**
 * The kept limits of a batch, in its order, once all have answered: the
 * sentences (memoryPending, "Name: …") and their parts (limitsKept).
 */
export const limitsSaid = (limits: (KeptLine | undefined)[], owns: (id: string) => boolean): KeptLimits => {
  const kept = limits.filter((k): k is KeptLine => !!k && owns(k.id));
  return kept.length ? { memoryPending: kept.map((k) => k.line), limitsKept: kept.map(({ name, why }) => ({ name, why })) } : {};
};

/**
 * Is this agent on the source: what it WILL use, or what its container still
 * runs NOW (a switch waiting for its rebuild leaves the old source's token in
 * the container, 30th audit). The count the list shows and the rule delete
 * applies.
 */
export const usesSource = (a: Agent, profileId: string): boolean =>
  a.aiProfileId === profileId || (a.appliedProfileId === profileId && a.state !== 'ARCHIVED' && !!a.runtimeRef);

/** The Claude models a new Anthropic source is stocked with, and the offline
 *  fallback for available-models. Newest-first; keep in step with pricing.ts. */
export const CURATED_ANTHROPIC_MODELS = [
  'claude-opus-4-8',
  'claude-sonnet-5',
  'claude-haiku-4-5',
  'claude-fable-5',
] as const;

/** A local model server must live on this box or a private network. */
export function isPrivateModelUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const h = u.hostname;
  return (
    h === 'localhost' ||
    h === '::1' ||
    /^127\./.test(h) ||
    /^10\./.test(h) ||
    /^192\.168\./.test(h) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h) ||
    // Not 169.254.* or *.internal: no model server lives there, and on a
    // cloud machine that is the metadata service (26th audit).
    h.endsWith('.local')
  );
}

/**
 * Reachability + model check for a local model server. The control plane can
 * reach the docker bridge (it owns it), so this validates the same address
 * the agent will use.
 */
export async function checkLocalServer(
  baseUrl: string,
  model: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  // Loopback is the trap: the control plane runs on the host and CAN reach
  // it, so a naive reachability probe passes — but the agent runs in a
  // container where localhost is the container itself. Reject it outright.
  const host = (() => {
    try {
      return new URL(baseUrl).hostname;
    } catch {
      return '';
    }
  })();
  if (host === 'localhost' || host === '::1' || /^127\./.test(host)) {
    return {
      ok: false,
      error:
        `${baseUrl} points at this machine's loopback, which an agent container ` +
        `cannot reach — inside a container "localhost" is the container itself. ` +
        `Use the docker bridge instead: http://172.17.0.1:11434/v1`,
    };
  }

  const root = baseUrl.replace(/\/v1\/?$/, '');
  let tags: { models?: Array<{ name?: string }> };
  try {
    const res = await fetch(`${root}/api/tags`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return { ok: false, error: `The model server answered ${res.status} at ${root}.` };
    tags = (await res.json()) as typeof tags;
  } catch {
    return {
      ok: false,
      error:
        `Couldn't reach a model server at ${baseUrl}. Note this address must work ` +
        `from inside a container — the host's own localhost does not. Try ` +
        `http://172.17.0.1:11434/v1, and make sure the server listens on more ` +
        `than loopback (Ollama: OLLAMA_HOST=0.0.0.0:11434).`,
    };
  }
  const names = (tags.models ?? []).map((m) => m.name).filter(Boolean) as string[];
  // A list with nothing in it is the server saying it has no model: any
  // model was taken, and the source saved could answer nothing (HB-1130).
  // An answer with no list at all says nothing either way, and is taken.
  if (Array.isArray(tags.models) && !names.length) {
    return {
      ok: false,
      error: `That server has no models yet, so it cannot run "${model}". Pull one there first (Ollama: ollama pull ${model}), then add the source.`,
    };
  }
  // A name with no tag is the one Ollama serves as its `:latest` (HB-1339).
  if (names.length && !localModelListed(names, model)) {
    return {
      ok: false,
      error: `That server has no model "${model}". It offers: ${names.slice(0, 8).join(', ')}.`,
    };
  }
  return { ok: true };
}

/**
 * The runtime a check judged (`checked`, the agent as read for it, `began`
 * when the check began, `read` what it read) is the one the agent has now: its
 * host, image pin and runtime name, and, for a check that read the running
 * container, no remake of it since that check began. A rebuild in place keeps
 * all three (the same runtime name, and an agent with no pin records no
 * image), though it may put another OpenClaw there (the fleet default changed
 * meanwhile): only its operation tells (runtimeRemadeSince, HB-1713). A check
 * that read an image is judged by that image's id instead (imageMoved), and
 * one that read nothing (not a Claude plan, or a model with no OpenClaw
 * minimum) by the row alone: a rebuild queued or under way changes nothing
 * it judged (HB-1713 review 1).
 */
function sameRuntime(store: Pick<Store, 'listOperations'>, checked: Agent, current: Agent, began: string, read: RuntimeRead | undefined): boolean {
  return checked.hostId === current.hostId && checked.image === current.image && checked.runtimeRef === current.runtimeRef &&
    (read?.kind !== 'container' || !runtimeRemadeSince(store, current.id, began));
}

export function createAiSources(deps: AiSourcesDeps): AiSources {
  const { store, providerFor, agentGone, detachClassIfDrifted, withSourceHold, kickRebuild, oweRebuild, recoverAfterRebuild } = deps;
  const { sourceSwitchRuntime, subscriptionRuntimeCheck, applyModelToRuntime, askToApply, pushModelList } = deps.models;
  /**
   * The image a check read, read again just before its write (coordination/judgedImage.ts
   * imageMovedOn, HB-1713 review 1): no machine asked when it read none, and one gone from
   * the list tells nothing (HB-1772 review 1).
   */
  const imageMoved = (hostId: string, read: RuntimeRead | undefined): Promise<boolean> => imageMovedOn(providerFor, hostId, read);

  /**
   * The switch itself, under the hold switchAgentToSource takes.
   * A class it leaves takes its memory limits with it, in that agent's own
   * turn: started here and not waited for, so a batch on a runner asleep
   * does not wait for each in turn. `limits` collects them, each the line
   * to say when its container kept the old ones; the caller waits for them
   * all at once (limitsSaid).
   */
  const switchAgentToSourceHeld = async (
    listed: Agent,
    target: AIProfile,
    opts: SwitchOpts,
    tally: SwitchTally,
    limits: Array<Promise<KeptLine | undefined>>,
  ): Promise<void> => {
    // The agent as it is when its step comes, and again after the runtime
    // check's wait, not as the batch listed it: one moved to a runner
    // meanwhile was switched onto this machine's login.
    const begun = store.getAgent(listed.id);
    if (!begun || agentGone(listed.id)) {
      tally.skipped.push({ name: listed.name, reason: 'it was deleted' });
      return;
    }
    if (begun.aiProfileId === target.id) return; // already here — nothing to do
    // Before the checks below, which must see the agent as it is when it is written.
    const began = new Date().toISOString();
    const runtime = await sourceSwitchRuntime(begun, target);
    // It read the image the switch rebuilds on (never the running container):
    // that image read again, with no wait between it and the write.
    const moved = await imageMoved(begun.hostId, runtime.read);
    const switched = store.transact(() => {
      const a = store.getAgent(listed.id);
      const skip = (reason: SwitchSkip['reason']) => { tally.skipped.push({ name: listed.name, reason }); };
      if (!a || agentGone(listed.id)) return skip('it was deleted');
      if (a.ownerId !== listed.ownerId) return skip('its owner changed meanwhile');
      if (a.aiProfileId === target.id) return;
      if (a.aiProfileId !== listed.aiProfileId) return skip('its source changed meanwhile');
      if (!store.getHost(a.hostId)) return skip(MACHINE_GONE);
      const problem = runtime.problem;
      if (problem) return skip(() => store.getAgent(listed.id)?.ownerId === (opts.requesterId ?? listed.ownerId)
        ? problem : 'Its runtime could not use that source. Ask the agent’s owner for details.');
      const current = store.getAIProfile(target.id);
      if (!current) return skip('that AI source was deleted meanwhile');
      if (machineLoginOnly(current) && store.getHost(a.hostId)?.kind !== 'local') {
        return skip("machine-login Max can't run on a runner — use a setup-token source");
      }
      if (a.ops && current.vendor === 'local') return skip("the Hatchabot agent can't use a local model");
      if (current.ownerId !== a.ownerId) {
        if (machineLoginOnly(current)) return skip("a machine-login Max source can't run another account's agent");
        if (!current.shared) return skip('that AI source is no longer shared with this agent’s owner');
      }
      if (agentWorkRefusal(a.id) || store.activeOperationFor(a.id)) {
        return skip('busy (a rebuild, a move or a backup) — switch it when that is done');
      }

      if (moved || !sameRuntime(store, begun, a, began, runtime.read) || target.kind !== current.kind || target.vendor !== current.vendor ||
          effectiveModel(begun, target) !== effectiveModel(a, current) ||
          (runtime.dropPin && (a.model !== begun.model || current.model !== target.model))) {
        return skip('its model or runtime changed during the check; try the switch again');
      }

      const set = store.setAgentAIProfile(a.id, current.id);
      if (set !== 'ok') return skip(set === 'no-agent' ? 'it was deleted' : 'that AI source was deleted meanwhile');
      // A newer pin stands when the current menu offers it. The runtime's
      // dropPin answer applies only to the pin it checked before the wait.
      if (a.model && (modelOverrideProblem(current, a.model) || (runtime.dropPin && a.model === begun.model))) {
        store.setAgentModel(a.id, null);
      }
      // The image its check judged, kept for its rebuild whenever that comes:
      // the one started below, a Rebuild pressed later, or the start that owes
      // it, after a restart too (HB-1772). Before, a stopped agent's owed
      // rebuild was built on whatever the tag named at its start.
      keepJudgedImage(store, a.id, runtime.read);
      const atNextStart = opts.rebuild && a.runtimeRef && a.state === 'STOPPED';
      if (atNextStart) oweRebuild(a.id);
      return { a, atNextStart, dropped: detachClassIfDrifted(a.id) };
    }, 'immediate');
    if (!switched) return;
    const { a, dropped } = switched;
    tally.switched++;
    if (runtime.unanswered && runtime.read?.kind === 'image') (tally.imageChecks ??= []).push({ name: a.name, reason: IMAGE_UNANSWERED });
    if (dropped.detached === true) tally.classDetached++;
    else if (dropped.detached === 'pending') tally.classDetachPending = (tally.classDetachPending ?? 0) + 1;
    // Stopped or asleep, it stays so and takes the new source when it next
    // starts: a rebuild would start it, on a source it may not have been meant
    // to spend on, and in Migrate all it may be another account's (HB-0411).
    // Its next start is a plain rebuild, so a recovery asked for here does not
    // run: the answer counts them, and Recover context is there once it is up.
    // So with any agent no rebuild started for here (archived, still being set
    // up, a rebuild refused): a recovery only runs chained to one, below.
    let recoveryChained = false;
    if (switched.atNextStart) {
      tally.atNextStart++;
    } else if (opts.rebuild && a.runtimeRef && a.state === 'RUNNING') {
      // Checkpoint only a RUNNING agent — a stopped one has no live turn to
      // summarise. Each runs as the first step of its own background rebuild.
      const checkpoint = opts.checkpoint === true;
      // The image its check judged goes with it: the fleet default tag moved
      // after this write and before the rebuild's render, the rebuild judges
      // the image it would land on again (HB-1763). Before, it was built on
      // whatever the tag named by then, an image no check judged.
      const read = runtime.read?.kind === 'image' ? runtime.read : undefined;
      const judgedImage = read ? { judgedImage: { image: read.image, ...(read.imageId ? { imageId: read.imageId } : {}) } } : {};
      const kicked = kickRebuild(a.id, { checkpoint, ...(opts.recoverAfter ? { recoverOn: target.id } : {}), ...judgedImage });
      if (kicked) {
        tally.rebuilding++;
        if (opts.recoverAfter) {
          // Chain onto the rebuild's own task so recovery runs on the NEW
          // source, after the container is healthy. Best-effort.
          recoverAfterRebuild(a.id);
          recoveryChained = true;
        }
      }
    }
    if (opts.recoverAfter && !recoveryChained) tally.notRecovered++;
    if (dropped.limits) limits.push(keptLine(a, dropped.limits));
  };
  const withMigrationSource: AiSources['withMigrationSource'] = (ownerId, sourceId, read) => {
    const project = () => {
      if (!store.isMachineOwner(ownerId)) return { denied: 'machine' } as const;
      const source = store.getAIProfile(sourceId);
      if (source?.ownerId !== ownerId) return { denied: 'source' } as const;
      return { value: read(source) };
    };
    return store.transact(project);
  };
  const switchReport: AiSources['switchReport'] = (ownerId, steps, limits) => store.transact(() => {
    const owns = (id: string) => store.getAgent(id)?.ownerId === ownerId;
    const tally = steps instanceof Map ? ownedSwitchTally(owns, steps) : steps;
    return { ...tally, skipped: switchSkips(tally.skipped), ...limitsSaid(limits, owns) };
  });
  const switchAgentToSource: AiSources['switchAgentToSource'] = (a, target, opts, tally, limits) =>
    withSourceHold(a.aiProfileId !== target.id ? target.id : undefined, () => switchAgentToSourceHeld(a, target, opts, tally, limits));

  // Change the default model with EXPLICIT control over which of the caller's
  // existing agents adopt it (the "select agents, hold the rest" apply). The
  // plain PATCH lets followers drift to the new default on their next
  // rebuild; this instead:
  //   • sets the new default,
  //   • clears the override on every SELECTED agent so it follows the new
  //     default (and optionally rebuilds it now), and
  //   • PINS every other agent of yours on this source to the model it runs
  //     today, so it never silently switches — the pinned models are kept on
  //     the menu so the pins stay valid.
  // Only your own agents are touched; a shared source's other users keep theirs.
  const applyDefaultModel: AiSources['applyDefaultModel'] = async (profile, ownerId, change, ledger) => {
    const newDefault = change.model;
    const applyIds = new Set(change.apply ?? []);

    const mine = store.listAgents(ownerId).filter((a) => a.aiProfileId === profile.id);
    // Each one's model as asked for when this began: a model chosen for it
    // during the runtime checks below is newer than this apply, and used to
    // be cleared or written over by what was read here (HB-0889).
    const initial = new Map(mine.map(a => [a.id, { pin: a.model, generation: store.modelGeneration(a.id) }]));
    const pinChanged = (a: Agent) => {
      const before = initial.get(a.id);
      return before && (before.pin !== a.model || before.generation !== store.modelGeneration(a.id));
    };
    // On a shared source, other accounts' followers move with the default too.
    const others = store.listAllActiveAgents().filter((a) => a.aiProfileId === profile.id && a.ownerId !== ownerId);
    const gone = (a: Agent) => a.state === 'DELETING' || a.state === 'DELETED';

    // The runtime checks come first, and are the only waits: nothing is
    // written until every one has answered, so a list that would be too long
    // is refused with nothing changed (HB-0907).
    // A selected agent whose OpenClaw is too old for the new default on a
    // subscription is held like the rest instead: switched, every message
    // would fail with an opaque HTTP 400 (subscriptionRuntimeProblem; the
    // rule a class model and the model route keep, audit #069). Said per
    // agent in `notSwitched` (HB-0232). An agent with no container is judged
    // on the image it would be built on, and so is one a rebuild waits for
    // (its switch onto this source, or its next start's: `waits`), which
    // brings the new default: on the image that rebuild lands on, not the
    // container it runs now (modelLandsOn, HB-1787).
    const checks = new Map<string, { agent: Agent; began: string; problem?: string; read?: RuntimeRead; moved?: boolean; waits?: true }>();
    const check = async (a: Agent) => {
      const began = new Date().toISOString();
      const waits = a.runtimeRef ? modelLandsOn(a) : undefined;
      const { problem, read } = await subscriptionRuntimeCheck(a, profile, newDefault, waits ? waits.rebuildOn : a.runtimeRef ? undefined : (a.image ?? null), waits?.runs);
      checks.set(a.id, { agent: a, began, problem, read, ...(waits ? { waits: true as const } : {}) });
    };
    for (const a of mine) if (applyIds.has(a.id)) await check(a);
    // Another account's agent that follows the default moves with it, so it
    // gets the same runtime check a ticked one of ours does: one whose
    // OpenClaw is too old for the new default on a subscription is pinned to
    // what it runs today instead (HB-0245). Counted, never named: they are
    // not the caller's agents. Each is checked whatever its pin: its owner
    // may clear the pin while these checks wait, and it then follows the
    // new default, which only a check lets it do.
    for (const a of others) if (!gone(a)) await check(a);
    // An agent that joined the source while those checks waited (moved onto
    // it, its own or another account's) is checked too before it may follow
    // the new default: a few rounds at most, as each round's checks are a
    // wait in which another may join. Before, one of the caller's followed
    // the new default unchecked, and another account's was held unchecked,
    // a pin its owner did not choose (HB-1342).
    const seen = new Set([...mine, ...others].map((a) => a.id));
    for (let round = 0; round < JOIN_ROUNDS; round++) {
      const joined = store.listAllActiveAgents().filter((a) => a.aiProfileId === profile.id && !gone(a) && !seen.has(a.id));
      if (!joined.length) break;
      for (const a of joined) {
        seen.add(a.id);
        await check(a);
      }
    }
    // One of the caller's not ticked, set back to follow the default while
    // those checks waited: that asks for the new default, so it gets a ticked
    // agent's check here; before, it was pinned to what it ran (HB-1181).
    const setBack = (a: Agent) => !a.model && pinChanged(a);
    for (const read of mine) {
      if (applyIds.has(read.id)) continue;
      const a = store.getAgent(read.id);
      if (!a || a.aiProfileId !== profile.id || gone(a) || !setBack(a)) continue;
      await check(a);
    }

    // An agent with no container was judged on the image it would be built
    // on: that image read again, last (HB-1713 review 1). None: no wait.
    for (const c of checks.values()) if (c.read?.kind === 'image') c.moved = await imageMoved(c.agent.hostId, c.read);

    // Runtime checks may wait. From this first read through the last write,
    // the menu and membership come from one writer-locked snapshot.
    const saved = store.transact(() => {
      const current = store.getAIProfile(profile.id);
      if (!current) return { refused: 'gone' as const, error: 'This AI source was deleted while its new default was being applied: nothing was changed.' };
      if (current.ownerId !== ownerId) return { refused: 'gone' as const, error: 'Not found' };
      const verdict = (a: Agent): { problem?: string; recheck?: true } | undefined => {
        const checked = checks.get(a.id);
        if (!checked) return undefined;
        if (!store.getHost(a.hostId)) return { problem: MACHINE_GONE, recheck: true };
        if (!!checked.waits !== !!(a.runtimeRef && modelLandsOn(a)) || current.kind !== profile.kind || current.vendor !== profile.vendor || checked.moved || !sameRuntime(store, checked.agent, a, checked.began, checked.read)) {
          return { problem: 'its runtime changed while the new model was being checked', recheck: true as const };
        }
        return checked;
      };
      /** Why an agent its check held was not switched: too old, or its runtime changed during the check (HB-1763). */
      const heldWhy = (checked: { recheck?: true } | undefined): 'runtime' | 'recheck' => (checked?.recheck ? 'recheck' : 'runtime');
      const members = store.listAllActiveAgents().filter(a => a.aiProfileId === profile.id && !gone(a));
      const own = members.filter(a => a.ownerId === ownerId);
      const ownById = new Map(own.map(a => [a.id, a]));
      const otherMembers = members.filter(a => a.ownerId !== ownerId);
      const ledgerBefore = new Map(own.map(a => [a.id, effectiveModel(a, current)]));
      const othersBefore = new Map(otherMembers.map(a => [a.id, effectiveModel(a, current)]));
      const notSwitched: Array<{ id: string; name: string; reason: string; why: NotSwitchedWhy }> = [];
      const oldDefault = current.model;
      // On a shared source, another account's pins are held the same way: its
      // stored pin was kept, but left off the menu effectiveModel ignored it
      // and moved that agent onto our new default (A098). Only a pin that was
      // valid before this call is added for its own sake.
      const oldMenu = [oldDefault, ...(current.models ?? [])];
      // The list asked for was read when Save was pressed (the app always
      // sends one): a model added to the source or taken off it while the
      // checks waited stays added or taken off, merged three ways against the
      // record this was given (HB-1340 review). Asked for none: the list as it
      // is now. The record it was given is read when the request arrives,
      // after an edit another window made while the dialog was open: the list
      // the editor read, sent with it, is the baseline then, so that edit
      // stays too (HB-1713).
      const was = change.modelsWas ?? profile.models ?? [], now = current.models ?? [];
      const extras = mergeModelEdit(change.models ?? now, was, now);
      // Held = "runs today": its override, or for a follower the
      // model it was last built with on this source (the page shows that one),
      // and the OLD default only when nothing was applied yet. A default saved
      // but not yet applied to it is not what it runs: pinned to that, the
      // "held" agent changed model at its next rebuild (audit #098).
      // Selected = clear the override so it follows the new default.
      const pins: Array<[string, string | null]> = [];
      // Each held model, and how many of the caller's agents and of other accounts' stay on it.
      const holders = new Map<string, { mine: number; tickable: number; others: number }>();
      const hold = (model: string, whose: 'mine' | 'others', canTick = false) => {
        const h = holders.get(model) ?? { mine: 0, tickable: 0, others: 0 };
        h[whose]++;
        if (whose === 'mine' && canTick) h.tickable++;
        holders.set(model, h);
      };
      const held: string[] = [];
      const selected: Agent[] = [];
      const following: Agent[] = [];
      for (const read of mine) {
        const a = ownById.get(read.id);
        if (!a) continue;
        const checked = verdict(a);
        // A model of its own chosen meanwhile stands. Set back to follow the
        // default meanwhile, it asks what this gives it: switched, and live.
        if (applyIds.has(a.id) && a.model && pinChanged(a)) {
          applyIds.delete(a.id);
          notSwitched.push({ id: a.id, name: a.name, reason: 'its model was changed while this applied, and that choice stands', why: 'changed' });
          hold(a.model, 'mine');
          continue;
        }
        // Not ticked, and set back to follow the default meanwhile (HB-1181):
        // checked and fine, it follows the new one as a ticked agent does.
        const wantsDefault = applyIds.has(a.id) || setBack(a);
        if (wantsDefault && checked && !checked.problem) {
          selected.push(a);
          following.push(a);
          if (a.model) pins.push([a.id, null]);
        } else {
          if (wantsDefault) {
            notSwitched.push({ id: a.id, name: a.name, reason: checked?.problem ?? 'it was set to follow the default while the new one was applied, too late to be checked, so it stays on what it runs', why: checked?.problem ? heldWhy(checked) : 'late' });
          }
          const runsNow = a.appliedProfileId === profile.id && a.appliedModel ? a.appliedModel : undefined;
          const runs = a.model ?? runsNow ?? oldDefault;
          if (a.model !== runs) pins.push([a.id, runs]);
          hold(runs, 'mine', !checked?.problem);
          held.push(a.id);
        }
      }
      // One of the caller's that joined while the checks waited (HB-1342): its
      // own pin on the list stands; following the default, it follows the new
      // one once its check let it. Too old, or joined too late to be checked,
      // it is held on what it runs, and named with why.
      for (const a of own) {
        if (initial.has(a.id)) continue;
        if (a.model && oldMenu.includes(a.model)) { hold(a.model, 'mine'); continue; }
        const checked = verdict(a);
        if (checked && !checked.problem) { following.push(a); continue; }
        const runsNow = a.appliedProfileId === profile.id && a.appliedModel ? a.appliedModel : oldDefault;
        pins.push([a.id, runsNow]);
        hold(runsNow, 'mine', !checked?.problem);
        held.push(a.id);
        const tooOld = checked?.problem;
        notSwitched.push({ id: a.id, name: a.name, reason: tooOld ?? 'it joined this source while the new default was applied, too late to be checked, so it stays on what it runs', why: tooOld ? heldWhy(checked) : 'late' });
      }
      // Another account's agent, as it is now too: one whose own pin (chosen
      // meanwhile, perhaps) is on the list keeps it; one following the default
      // follows the new one only when its check found it can run it. Too old,
      // or never checked (on the source only since the last round of checks
      // began), it is held on what it runs: holding changes nothing it runs,
      // where following unchecked could put it on a model its runtime refuses
      // (HB-0245).
      let othersHeld = 0, othersUnchecked = 0, othersRechecked = 0;
      // Each is told on its own timeline, once the change is written: its owner is not the caller (HB-1577).
      const othersTold: Array<{ id: string; kept: string; why: 'runtime' | 'late' | 'recheck' }> = [];
      // A stored pin can become effective again through the merged extras or a model another held agent needs.
      // Decide those models before assigning pins, independently of the order of the members.
      const keptMenu = new Set([...oldMenu, ...extras, ...holders.keys()]);
      const otherChecks = otherMembers.map(a => ({ a, checked: verdict(a), runsNow: a.appliedProfileId === profile.id && a.appliedModel ? a.appliedModel : oldDefault }));
      const fallbackModels = new Set(otherChecks.filter(({ a, checked }) =>
        (!a.model || !keptMenu.has(a.model)) && (!checked || checked.problem)).map(c => c.runsNow));
      for (const { a, checked, runsNow } of otherChecks) {
        if (a.model && (keptMenu.has(a.model) || fallbackModels.has(a.model))) { hold(a.model, 'others'); continue; }
        if (checked && !checked.problem) following.push(a);
        else {
          pins.push([a.id, runsNow]);
          hold(runsNow, 'others');
          othersHeld++;
          if (!checked) othersUnchecked++;
          else if (checked.recheck) othersRechecked++;
          othersTold.push({ id: a.id, kept: runsNow, why: checked ? heldWhy(checked) : 'late' });
        }
      }

      // Menu must contain the new default, the owner's extras, AND every held
      // model — otherwise effectiveModel treats a held pin as stale and the
      // agent drifts to the new default, defeating the hold. A source holds 16,
      // the held among them: a longer list, stored, is one the editor cannot
      // send back (HB-0907), so it is refused here, before anything is written.
      const menu = [...new Set([newDefault, ...extras, ...holders.keys()])];
      if (menu.length > SOURCE_MODELS_MAX) return { refused: 'menu-full' as const, error: menuFullError(newDefault, extras, holders) };
      // The ticked agents whose class pinned another model come off it in
      // one transaction with the new default (setAgentClassIf).
      for (const [id, model] of pins) {
        if (model === null) store.setAgentModel(id, null);
        else store.setAgentModel(id, model, { hatchabot: true });
      }
      store.aiSources.setAIProfileModel(profile.id, newDefault);
      store.aiSources.setAIProfileModels(profile.id, menu);
      // Another owner's stale pin isn't ours to clear.
      store.clearStaleAgentModels(profile.id, menu, ownerId);
      // One a rebuild waits for, judged able to run the new default on the
      // image that rebuild lands on: that image kept for it, so the rebuild
      // judges an image moved since (HB-1787).
      const finalSource = { ...current, model: newDefault, models: menu };
      for (const a of following) {
        const c = checks.get(a.id);
        if (c?.waits && effectiveModel(store.getAgent(a.id)!, finalSource) === newDefault) {
          keepModelJudgedImage(store, a.id, c.read);
        }
      }
      // Each ticked agent's runtime is asked for the new default here, with it:
      // one that follows the default has no model write of its own, and the
      // loop below reaches each in turn, so a restart before its turn left it
      // waiting for its rebuild (HB-0832). The next start serves what is left.
      // The caller's own only: `apply` may name another account's agent.
      for (const a of selected) askToApply(a.id);
      ledger('default-model', ledgerBefore);
      ledger('source-default', othersBefore);
      for (const t of othersTold) store.afterCommit(() => {
        deps.trace?.(t.id)('model.held_on_default_change', { kept: t.kept, to: newDefault, why: t.why });
      });
      const drops = selected.map(a => ({ agent: a, dropped: detachClassIfDrifted(a.id) }));
      return { current, menu, drops, held, notSwitched, othersHeld, othersUnchecked, othersRechecked };
    }, 'immediate');
    if (saved.refused) return saved;
    const { current, menu, drops, othersHeld, othersUnchecked, othersRechecked } = saved;

    // Apply the new default LIVE to the switched agents that are RUNNING —
    // OpenClaw reads the model per turn, so `models set` takes effect on the
    // next message with no rebuild or downtime. Stopped/archived switched
    // agents already had their override cleared, so they follow the new
    // default when they next start (nothing to rebuild).
    // applyModelToRuntime re-reads agent + profile from the store, so it sees
    // the NEW default (the local `profile` object above is stale after
    // setAIProfileModel — using it applied the OLD model to every agent).
    const applied = new Map<string, { how: ModelApplied; detached: Detach['detached'] }>();
    // A class dropped takes its memory limits with it, and the agent is told
    // its new budget; a container that kept the old ones is named. Each in
    // its own turn, waited for together at the end (limitsSaid).
    const limits: Array<Promise<KeptLine | undefined>> = [];
    for (const { agent: a, dropped } of drops) {
      // A member of a class still applying a change leaves it once that is done.
      if (dropped.limits) limits.push(keptLine(a, dropped.limits));
      const how = await applyModelToRuntime(a.id);
      applied.set(a.id, { how, detached: dropped.detached });
    }
    // The list changed too (the new default, the held models): every agent
    // on the source gets it, after the switched ones took their model (HB-0668).
    store.afterCommit(() => { void pushModelList(profile.id).catch(() => undefined); });
    const lines = await Promise.all(limits);
    return store.transact(() => {
      const owns = (id: string) => store.getAgent(id)?.ownerId === ownerId;
      const results = [...applied].filter(([id]) => owns(id)).map(([, result]) => result);
      const live = results.filter(r => r.how === 'live').length;
      const staged = results.filter(r => r.how === 'staged').length;
      const volumeGone = results.filter(r => r.how === 'gone').length;
      const classDetached = results.filter(r => r.detached === true).length;
      const classDetachPending = results.filter(r => r.detached === 'pending').length;
      const held = saved.held.filter(owns).length;
      const notSwitched = saved.notSwitched.filter(a => owns(a.id));

      // Deleted since the writes (every agent moved off it meanwhile): as it was written.
      const source = store.getAIProfile(profile.id);
      if (source && source.ownerId !== ownerId) return { refused: 'gone' as const, error: 'Not found' };
      const { secretRef: _s, ...safe } = source ?? { ...current, model: newDefault, models: menu };
      // `applied` counts agents this call actually touched. It previously
      // echoed applyIds.size, which over-reported when the caller passed ids
      // that aren't theirs (a shared profile's other users) — they're filtered
      // out of `mine`, so nothing happened to them.
      return { profile: safe, applied: results.length, held, live, staged, classDetached, ...(classDetachPending ? { classDetachPending } : {}), ...(volumeGone ? { volumeGone } : {}), ...(notSwitched.length ? { notSwitched } : {}), ...(othersHeld ? { othersHeld } : {}), ...(othersUnchecked ? { othersUnchecked } : {}), ...(othersRechecked ? { othersRechecked } : {}), ...limitsSaid(lines, owns) };
    });
  };

  // What models this profile could switch between — so the app can offer a
  // pick-list instead of making the owner hand-type IDs (a typo like
  // "claude-opus-4.8" provisions green and only fails on first use). Live for
  // a local server (it knows what it has pulled); a curated current list for
  // the cloud vendors. The route checks it is the caller's own or shared.
  const availableModels: AiSources['availableModels'] = async (profile, ownerId) => {
    if (profile.vendor === 'local') {
      if (!profile.baseUrl) return { models: [] };
      const root = profile.baseUrl.replace(/\/v1\/?$/, '');
      try {
        const res = await fetch(`${root}/api/tags`, { signal: AbortSignal.timeout(4000) });
        if (!res.ok) return { models: [], error: `The model server answered ${res.status}.` };
        const data = (await res.json()) as { models?: Array<{ name?: string }> };
        return { models: (data.models ?? []).map((m) => m.name ?? '').filter(Boolean) };
      } catch {
        return { models: [], error: "Couldn't reach the model server to list its models." };
      }
    }
    if (profile.vendor === 'openai') {
      // Live list: a key sees exactly the models its account may call. Chat
      // models only — the catalogue also carries embeddings, audio and image
      // ids an agent can't hold a conversation with.
      const key = profile.secretRef ? await deps.secretOf(profile.secretRef).catch(() => undefined) : undefined;
      if (!key) return { models: [] };
      try {
        const res = await fetch('https://api.openai.com/v1/models', {
          headers: { authorization: `Bearer ${key}` },
          signal: AbortSignal.timeout(6000),
        });
        if (!res.ok) return { models: [] };
        const data = (await res.json()) as { data?: Array<{ id?: string }> };
        const models = (data.data ?? [])
          .map((m) => m.id ?? '')
          .filter((id) => id && /^(gpt|o\d)/.test(id))
          .filter((id) => !/(embed|audio|whisper|tts|image|dall-e|moderation|realtime|transcribe)/.test(id))
          .sort();
        return { models };
      } catch {
        return { models: [] };
      }
    }
    if (profile.vendor === 'google') {
      // Live list, since key holders get exactly what their key can call.
      const key = profile.secretRef ? await deps.secretOf(profile.secretRef).catch(() => undefined) : undefined;
      if (!key) return { models: [] };
      // Every page: Google answers a page at a time with a token for the
      // next, and the first page alone was offered as the whole list, every
      // model past it left out with no word (HB-1129). Up to ten pages of a
      // thousand, all in one six seconds. A list read only in part is not
      // offered: Sync takes what Google does not list off the menu.
      const partial = { models: [], error: "Google's list of this key's models could be read only in part, so nothing is offered from it: try again in a moment." };
      const signal = AbortSignal.timeout(6000);
      const models = new Set<string>();
      let pageToken: string | undefined;
      let page = 0;
      try {
        for (; page < 10; page++) {
          const res = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&key=${encodeURIComponent(key)}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`,
            { signal },
          );
          if (!res.ok) return page ? partial : { models: [] };
          const data = (await res.json()) as { models?: Array<{ name?: string; supportedGenerationMethods?: string[] }>; nextPageToken?: unknown };
          for (const m of data.models ?? []) {
            const id = (m.name ?? '').replace(/^models\//, '');
            if (id && (m.supportedGenerationMethods ?? []).includes('generateContent')) models.add(id);
          }
          pageToken = typeof data.nextPageToken === 'string' && data.nextPageToken ? data.nextPageToken : undefined;
          if (!pageToken) return { models: [...models] };
        }
        return partial; // still another page after ten
      } catch {
        return page ? partial : { models: [] };
      }
    }
    // Anthropic. Prefer asking a LIVE agent on this profile what its runtime
    // actually serves: a static list once offered claude-opus-5, which the
    // claude-cli (Max) runtime has no catalog entry for — it became a fleet
    // default and every conversation broke on compaction. See runtimeModels.
    // The agent on the NEWEST OpenClaw is asked: the first one found could run
    // an older image (a runner's, a pinned one), whose smaller catalog pruned
    // the menu for every agent on the source (HB-0082). The answer says which
    // runtime it came from.
    // Every candidate's version is read before the newest two are asked for
    // their catalogue: taking the first twelve first left a newer runtime past
    // them unasked (HB-0565). One listing of each machine's containers, not
    // an inspect per agent, the machines at once; where a provider has no
    // listing or it failed, those agents are inspected, six at a time in all,
    // and no more than twelve of them, as the menu asked before (a listing
    // that fails on a big fleet does not become an inspect per agent).
    const running = store
      .listAgents(ownerId)
      .filter((a) => a.aiProfileId === profile.id && a.state === 'RUNNING' && a.runtimeRef);
    const byHost = new Map<string, Agent[]>();
    for (const a of running) { const onHost = byHost.get(a.hostId); if (onHost) onHost.push(a); else byHost.set(a.hostId, [a]); }
    // A machine not known here (gone from the list: providerFor throws) has its agents left out, not the menu failed.
    const known = [...byHost].flatMap(([hostId, onHost]) => { try { return [{ prov: providerFor(hostId), onHost }]; } catch { return []; } });
    const listings = await Promise.all(known.map(async ({ prov, onHost }) => {
      const listed = await prov.openclawVersions(onHost.map((a) => a.runtimeRef!)).catch(() => undefined);
      return { prov, onHost, listed };
    }));
    const versions: Array<{ a: Agent; v?: string }> = listings.flatMap(({ onHost, listed }) => (listed ? onHost.map((a) => ({ a, v: listed.get(a.runtimeRef!) })) : []));
    const unlisted = listings.flatMap(({ prov, onHost, listed }) => (listed ? [] : onHost.map((a) => ({ prov, a })))).slice(0, 12);
    versions.push(...await sixAtATime(unlisted, async ({ prov, a }) => ({ a, v: (await prov.info(a.runtimeRef!).catch(() => undefined))?.openclawVersion })));
    const newer = (x?: string, y?: string) => (x && y ? (openclawAtLeast(x, y) ? (openclawAtLeast(y, x) ? 0 : -1) : 1) : x ? -1 : y ? 1 : 0);
    versions.sort((x, y) => newer(x.v, y.v));
    const provOf = new Map(listings.flatMap(({ prov, onHost }) => onHost.map((a) => [a.id, prov] as const)));
    for (const { a: live, v } of versions.slice(0, 2)) {
      const found = await runtimeModels(provOf.get(live.id)!, live.runtimeRef!, 'anthropic');
      const usable = found.filter((m) => m.catalogued).map((m) => m.id);
      // Only trust a non-empty answer; an old CLI without --all returns nothing.
      if (usable.length && store.getAgent(live.id)?.ownerId === ownerId) {
        // Anything this profile still lists that the runtime does NOT serve is
        // junk (claude-opus-5 was exactly this). Report it separately instead of
        // blending it into the offered list, so the app can strip it from the
        // menu rather than keep presenting a model that breaks on compaction.
        const listed = [profile.model, ...(profile.models ?? [])].filter(Boolean) as string[];
        const stale = [...new Set(listed.filter((m) => !usable.includes(m)))];
        // Offered once per model: a dated id where the undated one is served
        // too only spent a place in the list (HB-0669). Stale is still read
        // against everything served, so a dated id a source lists is not junk.
        return { models: foldDatedIds(usable), stale, source: 'runtime' as const, ...(v ? { openclawVersion: v } : {}) };
      }
    }
    // Fallback: a curated current list (no live agent to ask yet, e.g. the
    // profile's first agent hasn't been created). Offline-safe.
    return { models: [...CURATED_ANTHROPIC_MODELS], source: 'curated' as const };
  };

  return { withMigrationSource, switchAgentToSource, switchReport, applyDefaultModel, availableModels };
}

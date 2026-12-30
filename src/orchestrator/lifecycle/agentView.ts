import { basename } from 'node:path';
import { maskSetupDescription } from '../../domain/templateParams.js';
import { formatMemoryCap } from '../../domain/memoryCap.js';
import { agentMemoryLimits, COMPRESSED_SWAP_FIX, defaultSwapAllowance } from '../../domain/swap.js';
import type { Agent } from '../../domain/types.js';
import { hiddenEnvNote } from '../../openclaw/compatibility.js';
import { opsDriftOf } from '../../ops/opsDrift.js';
import type { RuntimeInfo, RuntimeProvider } from '../../providers/provider.js';
import { agentWorkState } from '../../store/agentWorkState.js';
import { peersCsv, type Store } from '../../store/store.js';
import { isBusy } from '../coordination/busy.js';
import { publicOperation } from '../coordination/operations.js';
import { botStayed, dockerHoldOf } from '../coordination/dockerHold.js';
import { effectiveModel } from '../../domain/modelRefs.js';
import { foldersAtBuild } from '../coordination/foldersAtBuild.js';
import { foldersToOffer } from '../apps/folderShare.js';
import { waitingAccounts } from '../google/carriedAccounts.js';

/**
 * The agent as it leaves this process (HB-1619): the one shape the routes,
 * the agent list and PATCH send to the page and the CLI (`publicAgent`), and
 * the parts of it the agent list reads for each tile (`swapViewOf`, and
 * `peersNotInstalled`, which Start asks too). They were functions of
 * `registerRoutes` (src/api/routes.ts). No state.
 */
export interface AgentView {
  /** Project an agent for the requesting account, including on owner-only routes. */
  publicAgent(agent: Agent, viewerId: string, extra?: AgentViewExtras): Record<string, unknown>;
  /**
   * Its peers are not the ones its last rebuild installed (the call-agent
   * tool): its card's "peers changed", and Start's judgement
   * (rebuildOwedAtStart), which keeps no mark that nothing would clear once
   * the peers went back to what it has (HB-0465). The agent list and the bulk
   * Connect ask the same of all an owner's agents at once
   * (store.agentsWithPeersPending, in the same peersCsv form).
   */
  peersNotInstalled(agentId: string): boolean;
  /**
   * An agent's swap as the app shows it: the allowance it should have
   * (`swapAllowanceEffective`, "off" or a size), what its container runs with
   * (`swapInEffect`), how much of it is in swap now (`swapBytes`), and — when
   * an allowance is set but the host does not compress swap — why it is
   * withheld and the fix.
   */
  swapViewOf(a: Agent, running?: RuntimeInfo): Promise<Record<string, unknown>>;
}

// A newly added row or roster field must be selected before it goes on the wire.
const sharedFields = [
  'id', 'ownerId', 'name', 'slug', 'state', 'aiProfileId', 'sharedMemory',
  'icon', 'iconColor', 'ops', 'webOnly', 'hibernatedAt', 'createdAt', 'updatedAt',
] as const satisfies readonly (keyof Agent)[];
const ownerFields = [
  'persona', 'stateReason', 'hostId', 'runtimeRef', 'allowKnocks', 'exportedAt', 'rebuildHookDue',
  'rebuildOnStart', 'webOnlyIfNoBot', 'hibernate', 'wokenAt', 'hibernateMark',
  'sharedPaths', 'migratedTo', 'image', 'memoryCap', 'swapAllowance', 'memoryCapBaseline',
  'memoryCapBaselineStartedAt', 'memoryPeakSince', 'memoryPeakClearedAt', 'appliedProfileId',
  'appliedModel', 'appliedProfilePrevId', 'appliedProfileAt', 'group', 'classId',
  'attentionAck', 'sortOrder', 'parameters', 'paramValues', 'groupAccess', 'richMessages',
  'filesMaxMb', 'cronTriggers', 'browser', 'embedMode', 'appliedEmbedMode', 'embedIndexedAt',
  'embedIndexError', 'parentAgentId', 'gatewayPort',
] as const satisfies readonly (keyof Agent)[];

const sharedExtras = [
  'foreign', 'webChat', 'hostUnreachable', 'dockerDown', 'notAnsweringSince', 'deepLink', 'botUsername',
  'lastActiveAt', 'lastActivityAt', 'queuedForRebuild', 'unread', 'openclawVersion',
  'latestOpenclawVersion', 'updateAvailable', 'rebuiltAt', 'rebuildDueAt', 'startedAt', 'restarts', 'lastExitCode',
  'selfRestarts', 'memoryCapEffective', 'memoryPeakBytes', 'memoryCapHits', 'memoryKills',
  'swapAllowanceEffective', 'swapInEffect', 'swapBytes', 'rebuild',
] as const;
const ownerExtras = [
  'hostName', 'swapAllowanceDefault', 'swapWithheld', 'swapFix', 'diskOver', 'peersPending',
  'imageTrial', 'telegramSkipped', 'contextReset', 'stuck', 'budget', 'budgetPaused',
  'budgetSwitch', 'budgetCheaper', 'handoverCutOff', 'spendStep', 'spike', 'accessAlert',
  'machineStep', 'machineBudget', 'botPooled', 'botNamePending', 'botNamedAt',
  'searchTrouble', 'capabilityAlerts', 'instructionSize', 'modelWarm', 'imageIsDefault', 'progress',
] as const;
type AgentViewExtras = Partial<Record<(typeof sharedExtras)[number] | (typeof ownerExtras)[number], unknown>>
  & { role?: 'owner' | 'admin' | 'user'; otherChannels?: { kind: string; deepLink?: string; displayName?: string }[] };

function fieldsOf<T extends object>(value: T, fields: readonly (keyof T)[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of fields) {
    if (Object.hasOwn(value, key)) out[String(key)] = value[key];
  }
  return out;
}

/** The stored description of an imported template can contain the owner's setup answers. */
function memberPersona(agent: Agent): string {
  const original = agent.memberPersona;
  if (original === undefined && !agent.paramFiles && !agent.paramValues && !agent.parameters?.length) return agent.persona;
  if (original == null) return 'Shared agent';
  const preview = maskSetupDescription(original);
  return Object.values(agent.paramValues ?? {}).some(value => value && preview.includes(value)) ? 'Shared agent' : preview;
}

export interface AgentViewDeps {
  store: Store;
  providerFor: (hostId: string) => RuntimeProvider;
  /** The model its class wants, waiting for an image that can run it (the agent settings service's `classes`). */
  modelWaitingForImage: (agentId: string) => string | undefined;
  /** Being archived right now: the step and since when (the agent lifecycle service's `records`). */
  archivingNow: (agentId: string) => { at: string; step: string } | undefined;
}

export function createAgentView(deps: AgentViewDeps): AgentView {
  const { store, providerFor } = deps;

  const swapViewOf = async (a: Agent, running?: RuntimeInfo): Promise<Record<string, unknown>> => {
    const lim = agentMemoryLimits(store, a);
    const out: Record<string, unknown> = { swapAllowanceEffective: lim.swap ?? 'off', swapAllowanceDefault: defaultSwapAllowance() };
    if (running?.swapBytes !== undefined) out.swapBytes = running.swapBytes;
    if (running?.memorySwapLimitBytes !== undefined && running.memoryLimitBytes) {
      const extra = running.memorySwapLimitBytes - running.memoryLimitBytes;
      out.swapInEffect = running.memorySwapLimitBytes < 0 ? 'unlimited' : extra > 0 ? formatMemoryCap(extra) : 'off';
    }
    if (lim.swap) {
      const host = await providerFor(a.hostId).resources?.compressedSwap().catch(() => undefined);
      if (host && !host.compressed) Object.assign(out, { swapWithheld: host.why, swapFix: COMPRESSED_SWAP_FIX });
    }
    return out;
  };

  const peersNotInstalled = (agentId: string): boolean =>
    peersCsv(store.listAgentPeers(agentId)) !== store.appliedPeersCsv(agentId);

  const publicAgent: AgentView['publicAgent'] = (agent, viewerId, extra = {}) => {
    const state = agentWorkState(store, agent.id);
    const owner = agent.ownerId === viewerId && state?.ownerId === viewerId;
    const desired = store.getAIProfile(agent.aiProfileId);
    const desiredModel = desired ? effectiveModel(agent, desired) : undefined;
    const sources = dataSourcesFor(agent);
    const operation = publicOperation(state?.operation, { recovery: owner });
    const common = {
      ...fieldsOf(agent, sharedFields),
      model: agent.appliedModel ?? desiredModel,
      movedAway: agent.migratedTo ? true : undefined,
      otherChannels: extra.otherChannels?.map(({ kind, deepLink, displayName }) =>
        owner ? { kind, deepLink, displayName } : { kind, deepLink }),
      dataSummary: dataSummaryFor(sources),
      busy: isBusy(agent.id),
      archiving: deps.archivingNow(agent.id),
      // A membership labelled owner still belongs to a different account.
      role: !owner && extra.role === 'owner' ? 'user' : extra.role,
      ...fieldsOf(extra, sharedExtras),
    };
    if (!owner) return {
      ...common,
      persona: memberPersona(agent),
      envVars: [],
      dataSources: sources.map(({ id, kind, access, mountName, legacy, mountAtHostPath, hostPath }) => ({
        id: legacy ? `legacy:${mountName}` : id, kind, access, legacy,
        mountName: mountAtHostPath ? basename(hostPath ?? '') || 'Shared folder' : mountName,
      })),
      operation: operation && { kind: operation.kind, kindLabel: operation.kindLabel, status: operation.status },
      stateReason: agent.state === 'FAILED' && agent.stateReason ? 'Ask the agent’s owner for the failure details.' : undefined,
      // The tile shows a pending step. Instructions and failure details can name the owner's files.
      pendingAction: agent.pendingAction && !agent.pendingAction.received ? { type: agent.pendingAction.type } : undefined,
    };
    // Held while this machine's Docker has none of its agents (HB-1733), or by itself, its volume not there (`alone`, HB-1739): the page offers "Rebuild here, empty" in place of Start and Retry.
    // Its volume there now, but containers that are not Hatchabot's can still write into it (a copy, HB-1743): their names and the context they are on (`copying`, `copyingContext`), so its 🐳 notice gives the copy's words, as its reason does (HB-1759).
    const cls = agent.classId ? store.getAgentClass(agent.classId) : undefined;
    const held = dockerHoldOf(store, agent.id);
    const googleWaiting = waitingAccounts(store, agent.id).map((a) => a.email);
    const switched =
      (agent.appliedProfileId && agent.appliedProfileId !== agent.aiProfileId) ||
      (!!agent.appliedModel && !!desiredModel && agent.appliedModel !== desiredModel);
    return {
      ...common,
      ...fieldsOf(agent, ownerFields),
      operation,
      dataSources: sources,
      // A name OpenClaw keeps from the agent's commands says so, here and on a template's field for one (HB-2202).
      envVars: store.listAgentEnv(agent.id).map(({ id, name, createdAt }) => ({ id, name, createdAt, note: hiddenEnvNote(name) })),
      parameters: agent.parameters?.map((p) => (p.target === 'env' ? { ...p, note: hiddenEnvNote(p.key.toUpperCase()) } : p)),
      keepsLogins: agent.browser && agent.browserLogins ? true : undefined,
      // Beside `exportedAt`: that copy, or the move, has no Telegram bot, so it is given back here as ever (HB-2132).
      botStayed: botStayed(store, agent) || undefined,
      pendingAction: agent.pendingAction?.received ? undefined : agent.pendingAction,
      hasParamFiles: !!agent.paramFiles,
      gatewayTokenPredatesAdoption: agent.gatewayHandover === 'owed' || undefined,
      gatewayTokenMayPredateAdoption: ['check', 'historical-check', 'possibly-owed'].includes(agent.gatewayHandover ?? '') || undefined,
      gatewayTokenAwaitingVerification: agent.gatewayHandover === 'verifying' || undefined,
      hasGateway: !!(agent.gatewayPort && agent.gatewayToken),
      pendingModel: switched ? desiredModel : undefined,
      rebuildWaits: switched ? !!(agent.appliedProfileId && agent.appliedProfileId !== agent.aiProfileId) || !!agent.rebuildOnStart || (!!desiredModel && deps.modelWaitingForImage(agent.id) === desiredModel) : undefined,
      peersPending: peersNotInstalled(agent.id),
      foldersAsked: foldersAskedFor(agent),
      // The Google accounts its copy came with, still to be attached here (HB-2135).
      googleToAttach: googleWaiting.length ? googleWaiting : undefined,
      className: cls?.ownerId === viewerId ? cls?.name : undefined,
      profileModels: desired && desired.vendor !== 'local'
        ? [desired.model, ...(desired.models ?? [])].filter((m, i, a) => a.indexOf(m) === i)
        : [],
      profileDefaultModel: desired?.model,
      modelOverride: agent.model,
      opsDrift: agent.ops ? opsDriftOf(agent.id) : undefined,
      dockerHold: held ? {
        ...(held.context ? { context: held.context } : {}), ...(held.here ? { emptyHere: true } : {}), ...(held.alone ? { alone: true } : {}),
        ...(held.copying?.length ? { copying: held.copying, ...(held.copyingContext ? { copyingContext: held.copyingContext } : {}) } : {}),
      } : undefined,
      ...fieldsOf(extra, ownerExtras),
    };
  };

  /** Legacy shared_paths + data_sources, as one uniform list for the app. */
  const dataSourcesFor = (agent: Agent) => {
    /** What its container's build found of a folder: not there, so left out, or empty and owned by root (HB-2118). */
    const built = foldersAtBuild(store, agent.id);
    return [
    ...(agent.sharedPaths ?? []).map((p) => ({
      id: `legacy:${p}`,
      kind: 'folder' as const,
      access: 'ro' as const,
      mountName: basename(p),
      hostPath: p,
      mountAtHostPath: undefined,
      atBuild: built.get(p),
      legacy: true,
    })),
    ...store.listDataSources(agent.id).map((d) => ({
      id: d.id,
      kind: d.kind,
      access: d.access,
      mountName: d.mountName,
      hostPath: d.hostPath,
      atBuild: d.kind === 'folder' && d.hostPath ? built.get(d.hostPath) : undefined,
      mountAtHostPath: d.mountAtHostPath,
      repoUrl: d.repoUrl,
      // Public half of the deploy key — safe to show, and the owner needs it to
      // grant the repo access (as a read, or write for rw, deploy key).
      pubKey: d.pubKey,
      /** Why the last clone failed, so the card can say which repo is stuck
       *  instead of the owner digging through the audit log. */
      syncError: d.syncError,
      legacy: false,
    })),
    ];
  };

  /**
   * The folders of this machine its imported copy asked for and was not given
   * (HB-1999), those its owner can add now (apps/folderShare.ts,
   * foldersToOffer: the add route's own folder check, and none while it runs
   * on another machine). Undefined when none is left. Its owner's view only.
   */
  const foldersAskedFor = (agent: Agent) => {
    const asked = foldersToOffer(store, agent);
    return asked.length ? asked : undefined;
  };

  /** One-line "reads 2 folders · 1 writable folder" for the card. */
  const dataSummaryFor = (all: ReturnType<typeof dataSourcesFor>): string | undefined => {
    if (!all.length) return undefined;
    const folders = all.filter((d) => d.kind === 'folder');
    const mounted = folders.filter((d) => d.atBuild !== 'gone' && d.atBuild !== 'runner');
    const ro = mounted.filter((d) => d.access === 'ro').length;
    const rw = mounted.length - ro, missing = folders.length - mounted.length;
    const git = all.filter((d) => d.kind === 'git').length;
    const parts: string[] = [];
    if (ro) parts.push(`reads ${ro} folder${ro > 1 ? 's' : ''}`);
    if (rw) parts.push(`${rw} writable folder${rw > 1 ? 's' : ''}`);
    if (missing) parts.push(`${missing} folder${missing > 1 ? 's' : ''} not there`);
    if (git) parts.push(`${git} git repo${git > 1 ? 's' : ''}`);
    return parts.join(' · ');
  };

  return { publicAgent, peersNotInstalled, swapViewOf };
}

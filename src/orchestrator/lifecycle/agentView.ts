import { basename } from 'node:path';
import { formatMemoryCap } from '../../domain/memoryCap.js';
import { agentMemoryLimits, COMPRESSED_SWAP_FIX, defaultSwapAllowance } from '../../domain/swap.js';
import type { Agent } from '../../domain/types.js';
import { opsDriftOf } from '../../ops/opsDrift.js';
import type { RuntimeInfo, RuntimeProvider } from '../../providers/provider.js';
import { peersCsv, type Store } from '../../store/store.js';
import { isBusy } from '../coordination/busy.js';
import { publicOperation } from '../coordination/operations.js';
import { effectiveModel } from '../../domain/modelRefs.js';

/**
 * The agent as it leaves this process (HB-1619): the one shape the routes,
 * the agent list and PATCH send to the page and the CLI (`publicAgent`), and
 * the parts of it the agent list reads for each tile (`swapViewOf`, and
 * `peersNotInstalled`, which Start asks too). They were functions of
 * `registerRoutes` (src/api/routes.ts). No state.
 */
export interface AgentView {
  /**
   * The only shape an Agent leaves this process in. gatewayToken is a
   * credential for full agent control (served on demand by /gateway), so
   * stripping it belongs here rather than in each route's spread — four
   * mutation routes previously leaked it by returning the raw row. A member
   * of someone else's agent (`extra.role` not the owner's, or
   * `extra.foreign`) gets what it can do, never where the owner's files live.
   */
  publicAgent(agent: Agent, extra?: Record<string, unknown>): Record<string, unknown>;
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

  const publicAgent = (agent: Agent, extra: Record<string, unknown> = {}) => {
    const desired = store.getAIProfile(agent.aiProfileId);
    // What this agent WILL run: its own override if any, else the profile
    // default (local ignores the override — effectiveModel handles that).
    const desiredModel = desired ? effectiveModel(agent, desired) : undefined;
    const switched =
      (agent.appliedProfileId && agent.appliedProfileId !== agent.aiProfileId) ||
      (!!agent.appliedModel && !!desiredModel && agent.appliedModel !== desiredModel);
    return {
      ...agent,
      gatewayToken: undefined,
      // Keep its logins (HB-0680): whether it does. Its profile's id and the
      // sites are the owner's, from GET /v1/agents/:id/browser.
      browserLogins: undefined,
      browserSites: undefined,
      // Saved/applied library choices are read only through the owner-scoped
      // skills route, not the roster and detail views shared with members.
      curatedSkills: undefined,
      appliedCuratedSkills: undefined,
      keepsLogins: agent.browser && agent.browserLogins ? true : undefined,
      // An answered bot-token step is setup's to take up, not the owner's:
      // shown as setting up, so no app or CLI reads it as asked again.
      pendingAction: agent.pendingAction?.received ? undefined : agent.pendingAction,
      // The raw template layer is bulky file text — the app only needs to know
      // the values are editable; the PUT /params route re-reads the real thing.
      paramFiles: undefined,
      hasParamFiles: !!agent.paramFiles,
      hasGateway: !!(agent.gatewayPort && agent.gatewayToken),
      /** What the runtime is actually running right now. */
      model: agent.appliedModel ?? desiredModel,
      /** What it WILL run after a rebuild, when that differs from now. */
      pendingModel: switched ? desiredModel : undefined,
      /**
       * That model waits for a rebuild it is owed (a source switch, one due
       * at its next start, or the image its class's model needs:
       * modelWaitingForImage), rather than for a runtime that refused it:
       * the class list counts only the latter as "still on an old model".
       */
      rebuildWaits: switched ? !!(agent.appliedProfileId && agent.appliedProfileId !== agent.aiProfileId) || !!agent.rebuildOnStart || (!!desiredModel && deps.modelWaitingForImage(agent.id) === desiredModel) : undefined,
      /** True when the granted peer set differs from what was installed at the
       *  last rebuild — the call-agent tool is (re)installed on rebuild, so this
       *  agent needs one before it can consult its current peers. */
      peersPending: peersNotInstalled(agent.id),
      /** The agent's class name (for display/filter), resolved from classId. */
      className: agent.classId ? store.getAgentClass(agent.classId)?.name : undefined,
      /** The models this agent could switch to (its profile's menu), so the
       *  app can offer a per-agent picker without another round-trip. */
      profileModels: desired && desired.vendor !== 'local'
        ? [desired.model, ...(desired.models ?? [])].filter((m, i, a) => a.indexOf(m) === i)
        : [],
      profileDefaultModel: desired?.model,
      /** The raw per-agent override (undefined = follows the default), so the
       *  picker can show which choice is currently in effect. */
      modelOverride: agent.model,
      /** Everything this agent can access, unified: legacy read-only folders
       *  plus richer DataSources. One list so the app can show "what data does
       *  this agent have" at a glance. */
      dataSources: dataSourcesFor(agent),
      dataSummary: dataSummaryFor(agent),
      /** Per-agent environment variables — names only; the secret values are
       *  write-only and never leave the SecretStore. */
      envVars: store.listAgentEnv(agent.id).map((e) => ({ id: e.id, name: e.name, createdAt: e.createdAt })),
      /** Mid-operation (move, backup, export, adopt…): the state alone reads
       *  as a lie — a move shows STOPPED for a minute — so the app can show
       *  "working" instead of leaving the owner to think nothing is happening. */
      busy: isBusy(agent.id),
      /** Its long operation that is not over (operations.ts): running, interrupted
       *  by a restart, or held for the owner's choice — with the choices. */
      operation: publicOperation(store.activeOperationFor(agent.id)),
      /** Being archived right now (saving its conversation, then stopping): the step and since when. */
      archiving: deps.archivingNow(agent.id),
      /** Asleep (hibernate.ts): stopped by the idle rule; a message, its console or an ask wakes it. */
      hibernatedAt: agent.hibernatedAt,
      /** A copy was downloaded while it stood stopped: deleting it does not park its bot (web: del). */
      exportedAt: agent.exportedAt,
      /** A change is waiting for its next start, which is a rebuild (HB-0411). */
      rebuildOnStart: agent.rebuildOnStart,
      hibernate: agent.hibernate,
      /** The management agent's tool lockdown was loosened: key suspended. */
      opsDrift: agent.ops ? opsDriftOf(agent.id) : undefined,
      ...extra,
      // A member of someone else's agent gets what it can DO, never where the
      // owner's files live, their env var names, or its gateway port (26th audit).
      ...((extra.role !== undefined && extra.role !== 'owner') || extra.foreign === true
        // A legacy folder's id IS its path: renamed for them too (night review).
        ? { dataSources: dataSourcesFor(agent).map((d) => ({ ...d, hostPath: undefined, ...(d.legacy ? { id: `legacy:${d.mountName}` } : {}) })), envVars: [], gatewayPort: undefined, sharedPaths: undefined,
          // Why a stopped one did not start names the owner's machines (Store.markNotStarted).
          stateReason: agent.state === 'FAILED' ? agent.stateReason : undefined,
          // Members see that it is busy with something, never what or the owner's choices.
          operation: ((o) => o && { kind: o.kind, kindLabel: o.kindLabel, status: o.status })(publicOperation(store.activeOperationFor(agent.id), { recovery: false })) }
        : {}),
    };
  };

  /** Legacy shared_paths + data_sources, as one uniform list for the app. */
  const dataSourcesFor = (agent: Agent) => [
    ...(agent.sharedPaths ?? []).map((p) => ({
      id: `legacy:${p}`,
      kind: 'folder' as const,
      access: 'ro' as const,
      mountName: basename(p),
      hostPath: p,
      legacy: true,
    })),
    ...store.listDataSources(agent.id).map((d) => ({
      id: d.id,
      kind: d.kind,
      access: d.access,
      mountName: d.mountName,
      hostPath: d.hostPath,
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

  /** One-line "reads 2 folders · 1 writable folder" for the card. */
  const dataSummaryFor = (agent: Agent): string | undefined => {
    const all = dataSourcesFor(agent);
    if (!all.length) return undefined;
    const ro = all.filter((d) => d.kind === 'folder' && d.access === 'ro').length;
    const rw = all.filter((d) => d.kind === 'folder' && d.access === 'rw').length;
    const git = all.filter((d) => d.kind === 'git').length;
    const parts: string[] = [];
    if (ro) parts.push(`reads ${ro} folder${ro > 1 ? 's' : ''}`);
    if (rw) parts.push(`${rw} writable folder${rw > 1 ? 's' : ''}`);
    if (git) parts.push(`${git} git repo${git > 1 ? 's' : ''}`);
    return parts.join(' · ');
  };

  return { publicAgent, peersNotInstalled, swapViewOf };
}

import { DETACH_BUSY, pendingClassDetach } from '../coordination/classDetach.js';
import { writeChatSecret, retireChatSecrets } from '../../store/chatSecrets.js';
import { randomUUID } from 'node:crypto';
import type { ChannelConnector } from '../../channels/connector.js';
import type { CompositeTelegramProvisioner } from '../../channels/composite.js';
import type { Agent, Channel } from '../../domain/types.js';
import type { RuntimeProvider } from '../../providers/provider.js';
import type { SecretStore } from '../../secrets/secretStore.js';
import type { Store } from '../../store/store.js';
import { dropAppPending } from '../apps/appPending.js';
import { archiveAgent, ArchiveError } from './archive.js';
import { leaveBotToCopy } from '../../channels/leaveBot.js';
import { botMayAnswerElsewhere, botStayed, copyElsewhere, isThisMachine } from '../coordination/dockerHold.js';
import { envSettings } from '../../config/envCatalog.js';
import { containerOf } from '../console/browser.js';
import { dockerNames } from '../../domain/dockerNames.js';
import { boundedOperationOutcome } from '../../domain/consoleIdentityShape.js';
import { AgentBusyError, markBusy } from '../coordination/busy.js';
import { agentWorkRefusal, operationRefusalFor } from '../coordination/agentWork.js';
import { sameParkedApp, removeParkedApp, parkDiscordBot } from '../channels/discordPool.js';
import { eventLabel, IN_PROGRESS } from '../health/eventLabels.js';
import { beginOperation, buildCutOff, forgetFilesReplacing, handleFor, holdDeleteEnds, type OperationRecorder } from '../coordination/operations.js';
import { checkpointMemory } from '../memory/checkpoint.js';
import { createAgentRecord, SKIP_POOL } from '../provisioning/setup.js';
import { newNameRefusal } from '../coordination/agentName.js';
import { MACHINE_LOGIN_NO_RUNNER, machineLoginOnly, modelOverrideProblem } from '../../domain/sourceRules.js';
import { underWay } from '../../util/queues.js';

/** A new agent as the create route's body gives it (`CreateAgent` in src/api/agents/lifecycleRoutes.ts). */
export interface NewAgent {
  name: string;
  persona?: string;
  aiProfileId: string;
  hostId: string;
  sharedMemory?: boolean;
  model?: string;
  seedMembers?: string[];
  skipPool?: boolean;
  telegram?: boolean;
}

/** Why not, with the status the route answers and its words. */
export type RecordRefusal = { ok: false; status: number; error: string; operation?: string };

/**
 * A Delete refused because the agent's machine does not answer, nothing
 * changed: the machine's name, which `machineGone` gives back to go on
 * without it, and what stays on it then (HB-2097).
 */
export type MachineAwayRefusal = RecordRefusal & { code: typeof MACHINE_AWAY; machine: string; leftBehind: string };
export const MACHINE_AWAY = 'machine_away';

/**
 * An agent's record and what makes, keeps or ends it (HB-0808 step 11, part 2):
 * create, archive and unarchive, and delete, with the two markers the list
 * and the other features read (`archiving`, `deletesRunning`). Part of the
 * agent lifecycle service (agentLifecycle.ts). Nothing here knows HTTP: who
 * may ask, the first checks (the agent's, `refuseAgentWork`, the agent cap's place)
 * and the words of the answer are src/api/agents/lifecycleRoutes.ts's; a refusal is
 * a result with its status and words.
 *
 * A restart loses nothing of it (docs/architecture.md, "In-memory state,
 * sorted"): an archive is an operation on disk (archive.ts, settled by
 * `resumeArchive`), and a delete cut off leaves the agent DELETING in the
 * store, which Delete finishes (HB-0265).
 */
export interface AgentRecords {
  /**
   * Make an agent and start its setup. `capProblem` takes the agent cap's
   * place for the request (the route context's); `holdName` holds the name
   * until the request answers (HB-0305). The checks run in their order.
   */
  create(ownerId: string, data: NewAgent, guards: { capProblem: () => string | undefined; holdName: (key: string) => boolean }): { ok: true; agent: Agent } | RecordRefusal;
  /** Is it being archived (from the click to the state flip)? */
  isArchiving(agentId: string): boolean;
  /** The archive's step under way, and since when, for the agent's answer. */
  archivingNow(agentId: string): { at: string; step: string } | undefined;
  /** For a busy agent: its newest event, as a plain step ("re-indexing memory") with its time. */
  progressOf(a: Agent): { at: string; step: string } | undefined;
  /**
   * Archive it: keep the agent, give its bot back. `answer` is made before the
   * marker goes, as the route's answer was.
   */
  archive<T>(agent: Agent, opts: { checkpoint: boolean; requestedBy: string },
    answer: (out: { checkpointWarning?: string; botReturn: unknown }) => T): Promise<{ ok: true; value: T } | RecordRefusal>;
  /**
   * Bring an archived agent back: its parked bots, then setup (the route
   * checked the cap, the state and the hold). `answer` is made as setup is
   * kicked, as the route's answer was.
   */
  restore<T>(agent: Agent, answer: () => T): Promise<{ ok: true; value: T } | RecordRefusal>;
  /** Is a delete of it under way in this process? */
  isDeleting(agentId: string): boolean;
  /** Run `fn` as the agent's delete: marked meanwhile; a setup for an answered bot-token step skipped meanwhile goes on after. */
  whileDeleting<T>(agentId: string, fn: () => Promise<T>): Promise<T>;
  /**
   * Delete it, from waiting out its setup or rebuild to the tombstone. The
   * route checked who asks and `refuseAgentWork`. `answer` is made from the tombstone
   * as it is written, with what stayed on a machine that is gone.
   *
   * An agent on another machine that does not answer is refused before
   * anything is changed (`MachineAwayRefusal`): asleep, its container would
   * come back and answer on its bot. `machineGone`: its owner's word that this
   * machine, by name, is gone for good, as a held move takes theirs
   * (`copy-removed`, HB-0481). The agent then goes without its container, and
   * its bots are left to it as to a downloaded copy: never to another agent
   * here. Taken only while the machine does not answer, asked afresh each
   * time; one that does is asked to remove the container, as ever, and one
   * that is on while its Docker does not answer is neither: refused, as its
   * container may be running now.
   */
  remove<T>(agent: Agent, opts: { recycleBot?: string; machineGone?: string }, answer: (tombstone: Agent, leftBehind?: string) => T): Promise<{ ok: true; value: T } | RecordRefusal | MachineAwayRefusal>;
}

export interface AgentRecordsDeps {
  store: Store;
  /** Who records the operations a delete ends (their rows, and the journal their lines go to). */
  operations: OperationRecorder;
  secrets: SecretStore;
  providerFor: (hostId: string) => RuntimeProvider;
  trace: (agentId?: string) => (event: string, detail: Record<string, unknown>) => void;
  channel: CompositeTelegramProvisioner;
  /** A runner whose removal is under way: no agent is made on one (HB-0275). Its words, or undefined. */
  hostGoing: (hostId: string) => string | undefined;
  /** Its chat-app connector (Discord, Slack), from the channels service. */
  connectorFor: (kind: string) => ChannelConnector | undefined;
  /** Tell the people on a chat-app bot something, from the channels service. Returns how many were told. */
  dmChannelPeople: (agent: Agent, kind: Channel['kind'], secretRef: string, text: string) => Promise<number>;
  /** An archive's Discord and Slack bots parked and their people told (routes.ts; the boot's finish uses it too). */
  parkArchivedChannels: (agent: Agent) => Promise<void>;
  /** The agent settings service forgets a deleted agent. */
  forgetSettings: (agentId: string) => void;
  /** The conversations service forgets a deleted or archived agent's cached reads (HB-0914, HB-1362). */
  forgetConversations: (agentId: string) => void;
  /** The queue's (rebuildQueue.ts). */
  kickProvision: (agentId: string, opts?: { webOnlyIfNoBot?: boolean; queuedOperationId?: string }) => void;
  provisionWhenFree: (agentId: string) => void;
  inFlight: (agentId: string) => Promise<void> | undefined;
  callOff: (agentId: string) => void;
  logError: (detail: Record<string, unknown>, msg: string) => void;
  warn: (detail: Record<string, unknown>, msg: string) => void;
}

/** The queue, file service and records share the same archive and delete markers. */
export function createRecordActivity() {
  /**
   * Archives under way, from the click to the state flip: the checkpoint turn
   * alone is ~20 s, and the tile used to look untouched all that time, as if
   * the button had done nothing (2026-10-07). The list, the agent's own GET and
   * the CLI read it (`archiving`, `progress`).
   */
  const archiving = new Map<string, { at: string; step: string }>();
  /**
   * Deletes under way in this process. The page offers Delete on a DELETING
   * agent too (one a restart interrupted, HB-0265), so a second Delete while
   * the first still tears down is turned away rather than run beside it.
   * (An underWay: the route asks `isDeleting` and turns a second away.)
   */
  const deletesRunning = underWay();
  return {
    archiving,
    enterDelete: (id: string) => deletesRunning.enter(id),
    isArchiving: (id: string) => archiving.has(id),
    archivingNow: (id: string) => archiving.get(id),
    isDeleting: (id: string) => deletesRunning.has(id),
  };
}

export function createAgentRecords(deps: AgentRecordsDeps, activity = createRecordActivity()): AgentRecords {
  const { store, secrets, providerFor, trace, kickProvision, provisionWhenFree, inFlight, connectorFor, dmChannelPeople, parkArchivedChannels } = deps;
  const { archiving, isArchiving, archivingNow, isDeleting } = activity;

  const create: AgentRecords['create'] = (ownerId, data, guards) => {
    // Ownership, not mere existence: without this any authenticated caller
    // could run a container using the owner's AI credentials. Unknown-vs-
    // not-yours are the same answer on purpose. The one exception is a LOCAL
    // host: the machine is shared with every account on this installation
    // (see Store.listHosts) — what stays per-account is the AI credential.
    const profile = store.getAIProfile(data.aiProfileId);
    const host = store.getHost(data.hostId);
    if (!profile || (profile.ownerId !== ownerId && !profile.shared)) {
      return { ok: false, status: 400, error: 'Unknown AI profile' };
    }
    if (!host || (host.ownerId !== ownerId && host.kind !== 'local')) {
      return { ok: false, status: 400, error: 'Unknown host' };
    }
    { const going = deps.hostGoing(host.id); if (going) return { ok: false, status: 409, error: going }; }
    // A machine-login Max source (subscription, no stored token) IS the
    // operator's ~/.claude. Another account selecting it would mount that
    // directory into their container — refuse (family-member hardening). The
    // owner's own agents still use it; only cross-owner selection is blocked.
    if (profile.kind === 'subscription' && !profile.secretRef && profile.ownerId !== ownerId) {
      return { ok: false, status: 400,
        error:
          'That Max source uses its owner\'s machine login and can\'t be used by another account. ' +
          'Ask them to share a setup-token source instead, or use your own API-key source.',
      };
    }
    // A Claude Max profile reaches a runner only as a setup-token (secretRef
    // present) — that credential is injected as data. The machine-login flavour
    // mounts this box's ~/.claude, which a remote runner can't see.
    if (machineLoginOnly(profile) && host.kind !== 'local') return { ok: false, status: 400, error: MACHINE_LOGIN_NO_RUNNER };

    // A per-agent model override, if given, must belong to the profile's menu
    // and never applies to a local source.
    const modelProblem = modelOverrideProblem(profile, data.model);
    if (modelProblem) return { ok: false, status: 400, error: modelProblem };

    // Members default to ten live agents. Archives take no slot, and the
    // machine owner is exempt from the per-account and member ceilings.
    const capErr = guards.capProblem();
    if (capErr) return { ok: false, status: 429, error: capErr };

    const nameProblem = newNameRefusal(store, ownerId, data.name);
    if (nameProblem) return { ok: false, status: 409, error: nameProblem };
    // A rename to this name still under way (it holds the name until it
    // answers): made now, the rename then saved it too (HB-0305).
    if (!guards.holdName(`agent-name:${ownerId}:${data.name.trim().toLowerCase()}`)) {
      return { ok: false, status: 409, error: `An agent of yours is being renamed "${data.name.trim()}" right now. Pick another name, or try again in a moment.` };
    }

    const { seedMembers, skipPool, telegram, ...rest } = data;
    // Its row and what its first setup must know, written together: with no
    // Telegram, or with a bot of its own (skip the pool and walk BotFather).
    // The second is kept until the manual flow parks the agent with a
    // pendingAction, which drives every retry from then on. Each was its own
    // write after the row, and "skip the pool" was held in memory: a process
    // that ended in between left an agent whose Retry leased a pool bot its
    // owner had declined (HB-0837).
    const agent = store.transact(() => {
      const made = createAgentRecord(store, { ownerId, ...rest });
      if (telegram === false) store.setAgentWebOnly(made.id, true);
      if (skipPool) store.setAgentHold(made.id, SKIP_POOL, '1');
      return made;
    });
    // Must land before provisioning renders the config: allowFrom is seeded
    // onto the fresh volume there, and a member added afterwards would have to
    // pair like a stranger.
    for (const channelUserId of seedMembers ?? []) {
      // Skip anyone already admitted. Most importantly the OWNER: adopt seeds
      // from the source bot's allowFrom, which includes the owner's own
      // Telegram id — and createAgentRecord already bound it to the owner seat
      // via pair-once. Seeding it again would list the owner twice (owner seat
      // + a member row), the exact split link-owner-telegram.ts had to repair.
      // Also dedupes any repeated ids within seedMembers itself.
      if (store.getActiveMembershipByChannelUser(agent.id, channelUserId)) continue;
      store.insertMembership({
        id: randomUUID(),
        agentId: agent.id,
        userId: `telegram:${channelUserId}`,
        role: 'user',
        channelUserId,
        status: 'active',
        joinedAt: new Date().toISOString(),
      });
    }
    kickProvision(agent.id);
    return { ok: true, agent: store.getAgent(agent.id)! };
  };

  const progressOf = (a: Agent): { at: string; step: string } | undefined => {
    const arch = archivingNow(a.id);
    if (arch) return arch;
    if (a.state !== 'PROVISIONING' && a.state !== 'REBUILDING') return undefined;
    const last = store.listEvents([a.id], 1)[0];
    if (!last || !IN_PROGRESS.has(last.event)) return undefined;
    return { at: last.at, step: eventLabel(last.event, last.detail) };
  };

  const archive: AgentRecords['archive'] = async (agent, opts, answer) => {
    const { checkpoint } = opts;
    // Shown at once — on the tile, in the CLI, in every open browser — before
    // the waits below: the checkpoint alone is a whole agent turn (~20 s), and
    // until the state flipped the tile looked as if nothing had happened.
    const step = (what: string) => archiving.set(agent.id, { at: new Date().toISOString(), step: what });
    step(checkpoint ? 'archiving — saving its conversation to memory first' : 'archiving — stopping it and handing its bot back');
    trace(agent.id)('agent.archiving', { checkpoint });
    try {
      // Wait out an in-flight provision/rebuild: releasing the bot underneath one
      // would leave the finishing container polling a token that is back in the
      // pool and possibly already leased to somebody else.
      // A rebuild still waiting for a slot is called off, not waited through.
      deps.callOff(agent.id);
      const running = inFlight(agent.id);
      if (running) await running.catch(() => {});
      // Optionally distil the live conversation into MEMORY.md BEFORE we stop it —
      // a long archive may later restore into a fresh session that leans on
      // MEMORY.md rather than the old transcript. Must run while still RUNNING.
      // The checkpoint is an agent turn, so it can fail if the AI source is out of
      // credits — never block the archive on it, but surface a warning so the user
      // knows the summary wasn't saved.
      let checkpointWarning: string | undefined;
      if (checkpoint) {
        const r = await checkpointMemory(providerFor(agent.hostId), agent.runtimeRef!, agent.slug, trace(agent.id)).catch(() => ({ ok: false, detail: 'error' }));
        if (!r.ok) checkpointWarning = "Archived, but couldn't save the conversation to memory first — the AI source didn't complete (out of credits, expired, or unreachable?).";
      }
      step('archiving — stopping it and handing its bot back');
      let archived: Awaited<ReturnType<typeof archiveAgent>>;
      try {
        archived = await archiveAgent(
          { store, operations: deps.operations, secrets, provider: providerFor(agent.hostId), channel: deps.channel, log: trace(agent.id), requestedBy: opts.requestedBy,
            parkOtherChannels: parkArchivedChannels },
          agent.id,
        );
      } catch (err) {
        if (err instanceof AgentBusyError) return { ok: false, status: 409, error: err.userMessage };
        if (err instanceof ArchiveError) return { ok: false, status: 409, error: err.userMessage };
        deps.logError({ agentId: agent.id, err: String(err) }, 'archive failed');
        return { ok: false, status: 502, error: "Couldn't archive the agent — try again in a moment." };
      }
      // Not read again until it is brought back, in a new container: what
      // was cached of its sessions stayed until a restart (HB-1362).
      deps.forgetConversations(agent.id);
      // Done: the marker (cleared below) is not part of the answer. Where its
      // bot went, as it happened (HB-0476): null when it had none to give back.
      return { ok: true, value: answer({ checkpointWarning, botReturn: archived.bot ?? null }) };
    } finally {
      archiving.delete(agent.id);
    }
  };

  const restore: AgentRecords['restore'] = async (agent, answer) => {
    // Reclaiming a parked bot waits for its platform. Keep Delete and other
    // lifecycle changes out until the channels and state are committed; a
    // deleted agent must never regain credentials after its scrub (HB-0702).
    // refuseAgentWork was checked above with no await before this claim.
    if (pendingClassDetach(store, agent)) return { ok: false, status: 409, error: DETACH_BUSY };
    if (deps.channel.pool.restoreLeaseBlocked?.(agent.id)) {
      return { ok: false, status: 409, error: 'Restart Hatchabot to finish checking its archived Telegram bot before restoring this agent.' };
    }
    const release = markBusy(agent.id, 'unarchive');
    let queued: string;
    try {
    // The bots it left in the pool come back to it, if still there. Their
    // identity is checked with the platform again (a Slack deep link needs the
    // app id; a Discord one the bot user) so the row is whole.
    for (const kind of ['discord', 'slack'] as const) {
      const kept = store.discordBotArchivedFor(agent.id, kind);
      const conn = connectorFor(kind);
      if (!kept || !conn || store.getChannelForAgent(agent.id, kind)) continue;
      try {
        const secret = await secrets.get(kept.secretRef);
        const verified = await conn.verify(conn.credsFromSecret(secret));
        const restored = writeChatSecret(store.rawDb(), secrets, `channel/${agent.id}/${kind}`, secret, commit => {
          if (verified.accountId !== kept.applicationId || !sameParkedApp(store.getDiscordBot(kept.applicationId), kept)) return false;
          commit(ref => {
            store.insertChannel({
              id: randomUUID(), agentId: agent.id, kind, accountId: verified.accountId, secretRef: ref,
              deepLink: verified.deepLink, createdAt: new Date().toISOString(),
              settings: { ...verified.settings, displayName: verified.displayName, ...(verified.addToServerUrl ? { addToServerUrl: verified.addToServerUrl } : {}),
                warnings: verified.warnings, rooms: { mode: 'off' }, ...(kept.ownerId === null ? { pooledShared: true } : {}) },
            });
            store.deleteDiscordBot(kept.applicationId);
            return [kept.secretRef];
          });
          return true;
        });
        if (!restored) continue;
        trace(agent.id)('channel.attached', { kind, accountId: verified.accountId, fromPool: true, restored: true });
      } catch (err) {
        deps.warn({ agentId: agent.id, kind, err: String(err) }, 'parked bot not restored');
      }
    }
    // Nobody was asked about Telegram here: with no pool bot free it comes
    // back web-only and the owner is told (Alerts), rather than sitting in
    // PROVISIONING until someone pastes a token (2026-10-07). Its setup is
    // queued on disk with the state, in one transaction: a stop that comes
    // before the setup starts leaves it for the next start, which runs it
    // (resumeAnsweredSteps). Asked for in memory alone, the stopping queue
    // dropped it, and the next start failed the agent as interrupted
    // (HB-1698). Not committed: nothing changed, and it is said.
    try {
      queued = store.transact(() => {
        store.setAgentState(agent.id, 'PROVISIONING');
        store.setAgentWebOnlyIfNoBot(agent.id, true);
        // Its Slack app did not come back: who was linked on it is forgotten. A Slack id is one workspace's, and
        // the next app may be in another (HB-2138); a Discord id is the same everywhere, and stays.
        if (!store.getChannelForAgent(agent.id, 'slack')) store.deleteChannelForAgent(agent.id, 'slack');
        return beginOperation(deps.operations, 'provision', agent.id, { from: 'PROVISIONING', hostId: agent.hostId }, { queued: true }).id;
      }, 'immediate');
    } catch (err) {
      deps.logError({ agentId: agent.id, err: String(err) }, 'unarchive could not queue its setup');
      return { ok: false, status: 500, error: "Couldn't bring the agent back from the archive — try again in a moment." };
    }
    } finally { release(); }
    // No await between releasing the restore's lock and provision taking it.
    kickProvision(agent.id, { queuedOperationId: queued });
    return { ok: true, value: answer() };
  };

  const whileDeleting: AgentRecords['whileDeleting'] = async (agentId, fn) => {
    const done = activity.enterDelete(agentId);
    try { return await fn(); } finally {
      done();
      // Refused before it began (another change held the agent): setup for an
      // answered bot-token step, skipped while the delete ran, goes on.
      const after = store.getAgent(agentId);
      if (after?.state === 'PROVISIONING' && after.pendingAction?.received) provisionWhenFree(agentId);
    }
  };

  /**
   * The other machine an agent has a container on: its name, its provider and
   * how it is now: `answers`; `away`, nothing there takes a connection; or
   * `on`, it does and its Docker does not answer (`why`). Undefined on this machine.
   */
  const otherMachineOf = (agent: Agent) => {
    if (!agent.runtimeRef) return undefined;
    const host = store.getHost(agent.hostId);
    if (host && (host.kind === 'local' || isThisMachine(host))) return undefined;
    // Its machine was removed under it (before v2.171.0, HB-0275): known by its id alone, and never answers.
    const provider = host ? providerFor(host.id) : undefined;
    // Undefined: nothing here can tell (it is reached through another machine). Counted as on, its agent could never go.
    const connects = async () => !!provider && (!provider.runner || await provider.runner.takesConnections().catch(() => false));
    const ask = async (): Promise<{ is: 'answers' | 'away'; untested?: string } | { is: 'on'; why: string }> => {
      if (!provider || (await connects()) === false) return { is: 'away' };
      try { await provider.daemonId(); return { is: 'answers' }; } catch (err) {
        // Gone in the middle of the question, or on all along.
        const takes = await connects();
        if (takes === false) return { is: 'away' };
        const said = String(err instanceof Error ? err.message : err).replace(/^docker info failed on .*?: /, '').trim().split('\n').at(-1)!;
        const why = boundedOperationOutcome(said, 200).replace(/[.\s]+$/, '') || 'it said nothing';
        return takes ? { is: 'on', why } : { is: 'away', untested: why };
      }
    };
    return { name: host?.name.trim() || agent.hostId, provider, ask };
  };

  /** Archived, or moved to another Hatchabot: its container was seen stopped then, before its bots went elsewhere, and does not start by itself. */
  const seenStopped = (agent: Agent) => agent.state === 'ARCHIVED' || !!agent.migratedTo;

  /** What a delete without its machine leaves there, and what that may still do: read before it is confirmed, and after. */
  const leftBehindOn = (machine: { name: string; provider?: RuntimeProvider }, agent: Agent): string => {
    const ref = agent.runtimeRef!;
    const container = containerOf(ref, machine.provider) ?? ref;
    const volume = machine.provider?.volumeName(ref) ?? dockerNames(ref, envSettings.prefix.read()).volume;
    const google = store.listAgentConnections(agent.id).flatMap((c) => { const at = store.getConnection(c.connectionId); return at ? [at.email] : []; });
    const signedIn = [
      ...(google.length ? [`So does its access to the Google account${google.length === 1 ? '' : 's'} ${google.join(' and ')}: if somebody else has that machine now, remove Hatchabot's app at myaccount.google.com/permissions, then connect the account again here.`] : []),
      ...(agent.browserLogins ? ["So do its browser's saved logins: sign out of those sites everywhere."] : []),
    ];
    const stays = [`Its container (${container}) and volume (${volume}) stay on "${machine.name}", with its memory and the keys it was given.`, ...signedIn,
      "The copies in this machine's nightly backups may be the last of its memory you can reach: they are removed as they age out (14 days)."].join(' ');
    const cleanUp = `If "${machine.name}" ever comes back, remove them there: docker rm -f ${container}, then docker volume rm ${volume} (and any ${container}-browser).`;
    const bots = seenStopped(agent) ? [] : store.listChannelsForAgent(agent.id)
      .map((c) => (c.kind === 'telegram' ? `@${c.accountId}` : c.kind === 'slack' ? 'its Slack app' : 'its Discord bot'));
    if (!bots.length) return `${stays} ${cleanUp}`;
    const which = bots.join(' and ');
    return `${stays} ${cleanUp} Until then it may start by itself and answer on ${which}, so Hatchabot gives ${which} to no other agent and forgets the token. `
      + `To use ${which} again, make a new token first (for Telegram, /revoke in @BotFather): the old one, which that container has, then stops working.`;
  };

  const remove: AgentRecords['remove'] = async (agent, query, answer) => {
    const machine = otherMachineOf(agent);
    const gone = query.machineGone !== undefined;
    // A build a restart cut off goes on by itself, unless its machine is away (HB-2097).
    const goesOn = (): RecordRefusal | undefined => {
      const op = buildCutOff(store.activeOperationFor(agent.id));
      const why = op && operationRefusalFor(op, true);
      return why && { ok: false, status: 409, error: why.message, ...(why.operation ? { operation: why.operation } : {}) };
    };
    /** Why this Delete cannot go on with the machine as it is now; undefined: it is away, and named as gone, or it answers. */
    const refusedBy = (now: Awaited<ReturnType<NonNullable<typeof machine>['ask']>> | undefined): RecordRefusal | MachineAwayRefusal | undefined => {
      if (!machine || !now || now.is === 'answers') return goesOn();
      if (now.is === 'on') {
        return { ok: false, status: 409, error: `"${machine.name}" is on, but its Docker did not answer (${now.why}), so nothing was deleted. The agent may be running there now. Settings → Hosts → Check says what to put right; then delete it.` };
      }
      if (gone) return undefined;
      return { ok: false, status: 409, code: MACHINE_AWAY, machine: machine.name, leftBehind: leftBehindOn(machine, agent),
        error: machine.provider
          ? now.untested ? `"${machine.name}", the machine it is on, did not answer (${now.untested}), so nothing was deleted. Whether it is on cannot be tested from here, because of how it is reached: the agent may be running there now. If that machine is only asleep or offline, or its Docker is not running, delete the agent once that is put right. If it is gone for good, the agent can be deleted without it.`
          : `"${machine.name}", the machine it is on, does not answer, so nothing was deleted. If that machine is asleep or offline, delete the agent once it is back. If it is gone for good, the agent can be deleted without it.`
          : `The machine it is on ("${machine.name}") is no longer one of Hatchabot's, so its container there cannot be removed and nothing was deleted. The agent can be deleted without it.` };
    };
    if (gone) {
      if (!machine) return { ok: false, status: 400, error: 'It has no container on another machine: delete it without naming one as gone. Nothing was deleted.' };
      if (query.machineGone !== machine.name) return { ok: false, status: 400, error: `It is on "${machine.name}", so that is the machine to name. Nothing was deleted.` };
      if (query.recycleBot === '1') return { ok: false, status: 400, error: `Its bot can't be kept for another agent: its container on "${machine.name}" may still answer on it. Nothing was deleted.` };
    }
    // Before anything is called off, waited for or marked: asleep, it goes on as it was once its machine is back.
    { const no = refusedBy(await machine?.ask()); if (no) return no; }
    // Wait for any in-flight provision/rebuild: deleting underneath one would
    // let it re-create the container AFTER the purge, leaving an orphan that
    // still holds the bot token and keeps polling Telegram.
    // A rebuild still waiting for a slot is called off, not waited through.
    deps.callOff(agent.id);
    const running = inFlight(agent.id);
    if (running) await running.catch(() => {});
    // Asked now, after the waits: a machine that is back removes its container itself.
    const now = gone ? await machine?.ask() : undefined;
    if (now) { const no = refusedBy(now); if (no) return no; }
    const leftBehind = machine && now?.is === 'away' ? leftBehindOn(machine, agent) : undefined;
    const mayComeBack = leftBehind !== undefined && !seenStopped(agent);
    // Re-check busy AFTER those waits: a migrate/adopt could have grabbed the
    // flag the instant the rebuild released it, and purging the volume under
    // an in-progress export is loss.
    if (agentWorkRefusal(agent.id)) {
      return { ok: false, status: 409, error: 'Another operation is already running on this agent.' };
    }
    if (agent.state !== 'DELETING') store.setAgentState(agent.id, 'DELETING');
    // A pasted token held for its setup goes with it, from memory and disk.
    deps.channel.discardPending?.(agent.id);
    if (agent.runtimeRef && leftBehind === undefined) {
      try {
        await providerFor(agent.hostId).destroy(agent.runtimeRef, { purge: true });
      } catch (err) {
        // The runtime may still be alive (holding the bot token). Do NOT
        // release the bot or mark DELETED — that would orphan a poller. Park in
        // FAILED (a legal DELETING→FAILED move) so Delete stays retryable.
        store.setAgentState(agent.id, 'FAILED', 'Delete could not remove the runtime — tap Delete again.');
        deps.logError({ agentId: agent.id, err: String(err) }, 'destroy failed during delete');
        return { ok: false, status: 502, error: "Couldn't remove the agent's runtime — try Delete again in a moment." };
      }
    }
    // An adopt held on a torn copy ends here: the files it waited to put right
    // went with the volume (HB-0980). Only once the runtime is gone: a delete
    // that could not remove it leaves the hold, and Start still waits.
    { const held = holdDeleteEnds(store.activeOperationFor(agent.id)); if (held) handleFor(deps.operations, held.id).fail('The agent was deleted while this waited for your choice; its half-copied files went with it.'); }
    // And a build that waited for a machine that is gone.
    { const cut = leftBehind !== undefined ? buildCutOff(store.activeOperationFor(agent.id)) : undefined; if (cut) handleFor(deps.operations, cut.id).fail('The agent was deleted while this waited for its machine, which is gone.'); }
    // A management agent takes its jail with it: the doorman and the network.
    if (agent.ops && leftBehind === undefined) await providerFor(agent.hostId).opsJails?.removeOpsJail(agent.id).catch(() => {});
    // The runtime is gone (or its machine is); everything below is idempotent, so a retry after an
    // interrupted delete safely finishes the teardown.
    const channel = store.getChannelForAgent(agent.id);
    if (channel) {
      let leftToCopy = false;
      // A migrated-away agent's bot now belongs to the peer that received it.
      // Releasing it back into THIS pool would let a new local agent lease it
      // and fight the peer for the same token — release only when it stays ours
      // (as a shared house bot does when a member's agent moves, HB-2132).
      const stayed = botStayed(store, agent);
      if (!agent.migratedTo || stayed) {
        // A PASTED bot's token is parked in the pool BY DEFAULT — bots are the
        // scarce resource (Telegram's per-account ceiling), and the Bot pool
        // tab is where a token gets discarded on purpose. ?recycleBot=0 opts
        // out. (Pool-leased bots already return via release() below.)
        // Best-effort END TO END: recycling is a bonus, so no failure in it —
        // not even a pool without the newer methods — may block the delete.
        // A copy was downloaded (or moved by file) while it stood stopped: the
        // bot may answer from there, so it is not parked for the next agent here
        // unless asked (?recycleBot=1). Parked, the next agent polled the same
        // bot as the copy (audit, 2026-10-23).
        // Nor freed, if it is a pool bot: freed, the next agent leased it and
        // polled it beside the copy (audit #099; leaveBotToCopy).
        // Nor while it is held for its Docker having none of this machine's
        // agents (HB-1733 review 1 #5): its container may still run on the
        // Docker that has its volume, polling the bot.
        const heldElsewhere = botMayAnswerElsewhere(store, agent.id);
        // Nor while its container is on a machine said to be gone: should it
        // come back, that container starts and polls the bot (HB-2097).
        if ((copyElsewhere(agent) && !stayed || heldElsewhere || mayComeBack) && query.recycleBot !== '1') {
          trace(agent.id)('bot.not_parked', mayComeBack ? { why: 'machine gone' } : heldElsewhere ? { why: 'held' } : { why: 'a copy was downloaded', exportedAt: agent.exportedAt });
          leftToCopy = true;
          await leaveBotToCopy(deps.channel, channel.accountId, agent.id, (e, d) => trace(agent.id)(e, d), channel.secretRef);
        } else {
          if (query.recycleBot !== '0') {
            try {
              if (!deps.channel.pool.owns(channel.accountId)) {
                // Parked under the AGENT'S OWNER: their token, their pool slot —
                // never another user's next lease.
                const token = await secrets.get(channel.secretRef);
                await deps.channel.pool.addToPool(channel.accountId, token, agent.ownerId, { handoff: { agentId: agent.id, secretRef: channel.secretRef } });
              }
            } catch (err) {
              deps.warn({ agentId: agent.id, err: String(err) }, 'bot recycle into pool failed');
            }
          }
          // Name the agent: a pasted bot parked just above has no lease, and
          // without it the pool recorded no prior chatters (who could then win
          // the next lease's owner claim) and sent no goodbye (night review).
          await deps.channel.release(channel.accountId, { reason: 'deleted', agentId: agent.id, rowSecretRef: channel.secretRef });
        }
      }
      retireChatSecrets(store.rawDb(), secrets, () => {
        const current = store.getChannelForAgent(agent.id);
        store.deleteChannelForAgent(agent.id);
        if (leftToCopy && deps.channel.pool.owns(channel.accountId)) deps.channel.pool.markLeftToCopy(channel.accountId, agent.id);
        return [current?.secretRef];
      });
    }
    // Slack's app belongs to the owner and its tokens must not outlive the
    // agent; a Discord bot is parked in the pool for the next agent (best
    // effort — a bot that cannot be parked is discarded, never left behind).
    // ?recycleBot=0 forgets only one the owner gave: one leased from the pool
    // goes back to it, as a Telegram pool bot does through release(), and a
    // house bot to the house (HB-1419 review: it was thrown away). One leased
    // before the pool marked it (fromPool) is taken for one the owner gave.
    // Nor parked, as its Telegram bot is not, while a downloaded copy, its
    // other Docker or its container on a machine said to be gone may answer
    // on it, unless asked (?recycleBot=1, not for the last): parked, the next agent answered on it beside the copy (HB-1766). Its token here
    // goes; nobody is told it no longer answers, as it may.
    const elsewhere = (copyElsewhere(agent) || botMayAnswerElsewhere(store, agent.id) || mayComeBack) && query.recycleBot !== '1';
    for (const other of store.listChannelsForAgent(agent.id)) {
      const st = (other.settings ?? {}) as Record<string, unknown>;
      if (elsewhere) {
        trace(agent.id)('bot.not_parked', { kind: other.kind, why: mayComeBack ? 'machine gone' : copyElsewhere(agent) ? 'a copy was downloaded' : 'held' });
        try { store.reserveExistingSpare(other.accountId, other.kind, agent.id); }
        catch {
          store.setAgentState(agent.id, 'FAILED', 'Delete could not reserve its chat app — tap Delete again.');
          return { ok: false, status: 502, error: "Couldn't reserve the agent's chat app. Try Delete again." };
        }
      } else {
        const told = await dmChannelPeople(agent, other.kind, other.secretRef, `👋 ${agent.name} has been deleted by its owner. This bot no longer answers for it.`);
        if (told) trace(agent.id)('channel.farewell', { kind: other.kind, told });
        if (query.recycleBot !== '0' || st.pooledShared === true || st.fromPool === true) {
          try { await parkDiscordBot({ store, secrets }, agent.ownerId, other); continue; }
          catch (err) { deps.warn({ agentId: agent.id, err: String(err) }, 'discord bot park failed'); }
        }
      }
    }
    retireChatSecrets(store.rawDb(), secrets, () => {
      const refs = store.listChannelsForAgent(agent.id).map(row => row.secretRef);
      store.deleteChannelForAgent(agent.id, 'all');
      return refs;
    });
    // Every spare Discord or Slack bot kept for it while it was archived (a
    // restore that could not wear one leaves it kept, and the next archive
    // keeps another): none is left kept for the tombstone (HB-1661 review 2).
    // While a copy or its other Docker may answer on it, unless ?recycleBot=1,
    // it is the copy's, as the bots it wore are (above): forgotten here, its
    // token too. Otherwise offered to the next agent, on ?recycleBot=0 too:
    // where it came from is not recorded, and a bot taken from the owner's
    // own spare bots, so its token, could not be got back; the owner can
    // remove it from the spare bots. The scrub leaves these rows to this
    // (AGENT_CLEANUP). No lease takes a kept row, and each is written before
    // its token is let go.
    for (const kind of ['discord', 'slack'] as const) {
      for (const spare of store.discordBotsArchivedFor(agent.id, kind)) {
        if (!elsewhere) { store.upsertDiscordBot({ ...spare, archivedFor: undefined }); continue; }
        await removeParkedApp(store, secrets, spare);
      }
    }
    // Scrub the agent's other stored secrets so a tombstone leaves no live
    // credentials: data-source deploy keys and env-var values (both keyed by
    // the source/var id, so release() never touches them).
    // A failure keeps the rows that name them: the scrub below would erase
    // the last record of a live credential, so the delete parks in FAILED
    // (retryable, like a runtime that would not go) instead of DELETED.
    // Anything still missed is caught by the boot sweep (sweepOrphanAgentSecrets).
    try {
      await dropAppPending(store, secrets, agent.id);
      retireChatSecrets(store.rawDb(), secrets, () => {
        const refs = [
          ...store.listDataSources(agent.id).map((d) => d.secretRef),
          ...store.dataSourceRemovals(agent.id).map((r) => r.secretRef), // a removed source's key not yet scrubbed
          ...store.listAgentEnv(agent.id).map((e) => e.secretRef),
          `agent-call-token/${agent.id}`,
        ].filter((r): r is string => !!r);
        store.scrubAgentResidue(agent.id);
        return refs;
      });
    } catch {
      store.setAgentState(agent.id, 'FAILED', 'Delete could not remove all of its stored keys — tap Delete again.');
      deps.logError({ agentId: agent.id }, 'secret delete failed during delete');
      return { ok: false, status: 502, error: "Couldn't remove all of the agent's stored keys — try Delete again in a moment." };
    }
    store.deleteSnapshotsFor(agent.id);
    store.deleteEventsFor(agent.id);
    // Kill any outstanding invite links: redeeming one after deletion would
    // mint a membership against a tombstone with no bot to talk to.
    store.expireInvitesFor(agent.id);
    forgetFilesReplacing(agent.id);
    deps.forgetSettings(agent.id);
    deps.forgetConversations(agent.id);
    // Its timeline went with it: the log keeps what is still on that machine.
    if (leftBehind !== undefined) trace()('agent.left_behind', { agentId: agent.id, machine: machine!.name, leftThere: leftBehind });
    return { ok: true, value: answer(store.setAgentState(agent.id, 'DELETED'), leftBehind) };
  };

  return {
    create,
    isArchiving, archivingNow,
    progressOf,
    archive,
    restore,
    isDeleting,
    whileDeleting,
    remove,
  };
}

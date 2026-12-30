import { routeFactoryStartup } from './bootFactories.js';
import { createPublicAccessRecord, registerPublicAccess } from './publicAccess.js';
import { envFilePath } from '../config/envFile.js';
import { envSettings } from '../config/envCatalog.js';
import { withSignInAdmission, withRouteShutdown } from './appShutdown.js';
import type { AppShutdown } from '../util/appShutdown.js';
import { hostGit } from '../orchestrator/apps/apps.js';
import { claudePlanAllowed } from '../config/claudePlan.js';
export { claudePlanAllowed };
import { databaseDir } from '../envCompat.js';
import { fleetDefaultImage } from '../config/fleetImage.js';
import { join, resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { registerCompression, registerHttpPolicy } from './httpPolicy.js';
import { createOpsListener, type OpsDoor, type OpsListener } from '../ops/opsServer.js';
import { hashPassword, newRecoveryCode, normalizeRecoveryCode } from './signIn/accountsAuth.js';
import { loadHeldTokens, serviceIntervals, serviceRestart, startRouteBackgroundWork } from './bootSchedules.js';
import { localAccountsForMode, loopbackIsRemote, registerAuth, registerSignInPrelude, createSignInThrottle, throttled, noteFailure, openDoor, type AuthOptions } from './signIn/auth.js';
import { proxyListenerState, proxyPort } from './proxyListener.js';
import { APP_VERSION } from '../domain/appVersion.js';
import { registerReleaseNotesRoutes } from './machine/releaseNotesRoutes.js';
import { createPageScripts, registerJoinPage, registerPageFiles, registerPageRoutes } from './machine/pageRoutes.js';
import { UP_TRIES, upEveryMs, type UpWait } from '../orchestrator/coordination/afterRestart.js';
import { cappedModelOf, syncContextCap } from '../orchestrator/memory/compaction.js';
import { iconCompleterFor } from './ops/mgmtLlm.js';
import { createOpsDoorHandlers, registerMgmtChat, type MgmtChatDeps } from './ops/mgmtChat.js';
import { createMgmtCards, tellInterruptedConfirms, type InterruptedConfirm } from '../orchestrator/ops/mgmtCards.js';
import { createPublicSwitch, registerReachRoutes, type PublicRecovery } from './machine/reachRoutes.js';
import { registerInspectRoutes } from './agents/inspectRoutes.js';
import { registerClassRoutes } from './agents/classRoutes.js';
import { registerModelRoutes } from './agents/modelRoutes.js';
import { registerAiSourceRoutes } from './usage/aiSourceRoutes.js';
import { registerChannelRoutes } from './chat/channelRoutes.js';
import { registerBackupRoutes } from './data/backupRoutes.js';
import { registerAppRoutes } from './data/appRoutes.js';
import { registerMachineRoutes } from './machine/machineRoutes.js';
import { registerImageRoutes } from './machine/imageRoutes.js';
import { registerUsageRoutes } from './usage/usageRoutes.js';
import { registerGoogleRoutes } from './data/googleRoutes.js';
import { registerHealthRoutes } from './machine/healthRoutes.js';
import { registerOpsAgentRoutes } from './ops/opsAgentRoutes.js';
import { registerProblemReportRoutes, reportAddressHosts, reportVersion } from './ops/problemReportRoutes.js';
import { registerTransferRoutes } from './data/transferRoutes.js';
import { registerAdoptRoutes } from './data/adoptRoutes.js';
import { createAdopts } from '../orchestrator/transfer/adopts.js';
import { createTransfers, type TransfersDeps } from '../orchestrator/transfer/transfers.js';
import { registerSkillRoutes } from './data/skillRoutes.js';
import { registerVoiceRoutes } from './console/voiceRoutes.js';
import { registerFileRoutes } from './data/fileRoutes.js';
import { registerEmbedderRoutes } from './machine/embedderRoutes.js';
import { registerConversationRoutes } from './chat/conversationRoutes.js';
import { createConversations } from '../orchestrator/conversation/conversations.js';
import { registerConsultRoutes } from './chat/consultRoutes.js';
import { consultLimitsFromEnv } from '../orchestrator/consult/consults.js';
import { buildMemoryServices, createMemoryHistoryPort } from './chat/memoryServices.js';
import { registerMemoryRoutes } from './chat/memoryRoutes.js';
import { askTimeoutFromEnv } from '../orchestrator/memory/agentMemory.js';
import { registerDefinitionRoutes } from './agents/definitionRoutes.js';
import { registerAgentSecretRoutes } from './agents/agentSecretRoutes.js';
import { createAgentSecrets } from '../orchestrator/agentSecrets/agentSecrets.js';
import { registerHomeScreenRoutes } from './agents/homeScreenRoutes.js';
import { createHomeScreen } from '../orchestrator/homeScreen/homeScreen.js';
import { registerModelChangeRoutes } from './usage/modelChangeRoutes.js';
import { createRequestLedger, registerRecommendationTrace } from './usage/requestLedger.js';
import { createModelChanges } from '../orchestrator/usage/modelChanges.js';
import { buildFileServices } from './data/fileServices.js';
import { createSkills } from '../orchestrator/skills/skills.js';
import { createAgentVoice } from '../orchestrator/voice/agentVoice.js';
import { registerMachineSettingsRoutes } from './machine/machineSettingsRoutes.js';
import { registerTailscaleRoutes } from './machine/tailscaleRoutes.js';
import { registerConfigRoutes } from './machine/configRoutes.js';
import { registerAccountsRoutes } from './signIn/accountsRoutes.js';
import { createReach } from '../orchestrator/reach/reach.js';
import { signinLinkAudience } from './signIn/signinLink.js';
import { createSignIn } from '../orchestrator/accounts/signInChanges.js';
import { createSecurity } from '../orchestrator/accounts/security.js';
import { createIdentityVerifier } from './signIn/identity.js';
import { createAccounts } from '../orchestrator/accounts/accounts.js';
import { createMachineSettings } from '../orchestrator/settings/machineSettings.js';
import { createSettingsWait } from '../orchestrator/lifecycle/agentSettings.js';
import { createAgentRecords, createRecordActivity } from '../orchestrator/lifecycle/agentRecords.js';
import { createBrowserSweep } from '../orchestrator/console/agentBrowsers.js';
import { createPower } from '../orchestrator/lifecycle/power.js';
import { buildRebuildServices } from './agents/rebuildServices.js';
import { createMemoryLimits } from '../orchestrator/lifecycle/memoryLimits.js';
import { createAgentLifecycle, createLifecycleStop } from '../orchestrator/lifecycle/agentLifecycle.js';
import { createAgentEdits } from '../orchestrator/lifecycle/agentEdits.js';
import { createFilesCap } from '../orchestrator/lifecycle/filesCap.js';
import { createAgentView } from '../orchestrator/lifecycle/agentView.js';
import { createDefaultAliases } from '../orchestrator/lifecycle/defaultAliases.js';
import { createSelfRestarts } from '../orchestrator/lifecycle/selfRestarts.js';
import { resumeMemberAccess } from '../orchestrator/members/members.js';
import { createAfterStart, type AfterStartDeps } from '../orchestrator/lifecycle/afterStart.js';
import { registerLifecycleRoutes } from './agents/lifecycleRoutes.js';
import { createAiSources } from '../orchestrator/sources/aiSources.js';
import { createSourceChanges } from '../orchestrator/sources/sourceChanges.js';
import { createWarmLocalModels } from '../orchestrator/sources/warmModels.js';
import { createMemorySearch, type MemorySearch } from '../orchestrator/memorySearch/memorySearch.js';
import { createAppsAndSources } from '../orchestrator/apps/appsAndSources.js';
import { createChatConnectors } from '../orchestrator/channels/chatBots.js';
import { createChannels } from '../orchestrator/channels/channels.js';
import { createConsoleSessionEvents } from './console/consoleSessionEvents.js';
import { createConsoles } from '../orchestrator/console/consoles.js';
import { createMembersAndInvites } from '../orchestrator/members/membersAndInvites.js';
import { resumeFirstContacts } from '../orchestrator/members/claim.js';
import { registerBrowserRoutes } from './console/browserRoutes.js';
import { createConsoleSessionReaders, consoleSessionWatch, registerConsoleRoutes } from './console/consoleRoutes.js';
import { createRouteHostProviders, createRuntimeEventLog, hostRemovalRefusal } from '../orchestrator/machines/hostProviders.js';
import { registerMemberRoutes } from './chat/memberRoutes.js';
import { createUsageAndBudgets } from '../orchestrator/usage/usageAndBudgets.js';
import { createSchedules } from '../orchestrator/schedules/schedules.js';
import { registerScheduleRoutes } from './data/scheduleRoutes.js';
import { createProblemReports } from '../orchestrator/diagnostics/problemReports.js';
import { createHealthChecks } from '../orchestrator/health/healthChecks.js';
import { createHatchabotAgent, createOpsTurns, unjailedOpsAllowed } from '../orchestrator/ops/hatchabotAgent.js';
import { createOwnerNotes } from '../orchestrator/ops/ownerNotes.js';
import { createTrace } from '../orchestrator/coordination/trace.js';
import { createOperationRecorder, runInBackground } from '../orchestrator/coordination/operations.js';
import { resumeBootOperations } from '../orchestrator/lifecycle/bootRecovery.js';
import { IMAGE_TAG_RE, type RouteContext } from './routeContext.js';
import { tellOwner } from '../channels/notify.js';

/** The largest file (or folder as .tar.gz) that moves through an agent's Files tab, either way. */
const FILE_MAX_BYTES = Math.max(1, Number(process.env.HATCHABOT_FILE_MAX_MB ?? 512)) * 1024 * 1024;
import { createHibernationCheck, reservationBlocksWork } from '../orchestrator/coordination/agentWork.js';
import { createHibernation, type Hibernation } from '../orchestrator/lifecycle/hibernation.js';
import { createBootPinSweep } from '../orchestrator/sources/runtimePins.js';
import { createOperationsResume } from '../orchestrator/lifecycle/operationsResume.js';
import { registerOwnerReplies } from './ownerReplies.js';
import { createAgentChecks } from './agentChecks.js';
import { createRequestHolds, registerRequestHolds } from './requestHolds.js';
import { createOperationReplies } from './operationReplies.js';
import { latePorts } from './latePorts.js';
import { createWebChatTurns, registerWebChatRoutes, type WebChatDeps } from './chat/webChat.js';
import type { ApiDeps } from './apiDeps.js';

export type { ApiDeps } from './apiDeps.js';

// Cross-area calls whose implementations are built after their callers.
type Later = {
  budgets: Pick<RouteContext['usage']['budgets'], 'cheaperRefused' | 'disownPauseOnStop'>;
  hibernation: Pick<Hibernation, 'deps' | 'ensureAwake'>;
  startEffects: Pick<AfterStartDeps, 'browsersNow' | 'limitsCheck' | 'syncConsoleWhenUp' | 'connSyncDeps'>;
  memorySearch: Pick<MemorySearch, 'forProvision' | 'forRemoval' | 'forget' | 'sharedSearchOn' | 'local' | 'switchPendingFor'>;
  runPendingApp: RouteContext['apps']['installed']['runPendingApp'];
  /** The management agents' door, built with its handlers once what they answer with is (below). */
  opsDoor: OpsListener;
};

function buildRouteServices(app: FastifyInstance, deps: ApiDeps, shutdown: AppShutdown,
  factoryStartup: ReturnType<typeof routeFactoryStartup>) {
  const { createAgentSettings, createBackups, createMachines, createConnectionsAndAccess } = factoryStartup;
  const { store, secrets } = deps;
  const sessions = deps.sessions ?? {};
  const envPath = deps.envPath ?? envFilePath;
  const { throttle } = sessions.publicAccess ?? { throttle: { throttled, noteFailure } };
  // Cancel shared boot waits before individual services begin to stop.
  const routesStop = new AbortController();
  shutdown.onStop('routes', () => routesStop.abort());
  const intervals = serviceIntervals();
  // A line to the log AND to the agent's timeline (orchestrator/coordination/trace.ts), handed to every service.
  const trace = createTrace({ store, info: (detail, event) => { app.log.info(detail, event); } });
  // Who records the long operations, shared by all that begin and settle them
  // (orchestrator/coordination/operations.ts): over this store, into the boot's journal (index.ts) or this app's log.
  const operations = createOperationRecorder(store, deps.operationJournal ?? ((event, detail) => { app.log.info(detail, event); }));

  /** Password accounts sign in here: accounts mode, or Google sign-in with them added (docs/identity.md). */
  const localAccountsOn = () => localAccountsForMode(deps.authMode);
  const telegramFetch: typeof fetch = (url, init) => (deps.oauthFetch ?? fetch)(url, init);
  // Each host's runtime provider, the runners' kept for the process, and the
  // runners being removed (orchestrator/machines/hostProviders.ts).
  const { hosts: hostProviders, registered: acceptProviders } = createRouteHostProviders({
    volumeEventForHost: createRuntimeEventLog(store, (event, detail) => app.log.warn(detail, event)),
    shutdown, store, providers: deps.providers, remoteProviders: deps.remoteProviders, hostProviders: deps.hostProviders,
  });
  const { providerFor } = hostProviders;
  // Web chat turns in flight (api/chat/webChat.ts): one per person at a time; the busy answer reads them.
  const webChatTurns = createWebChatTurns();
  const late = latePorts<Later>({
    budgets: true, hibernation: true, startEffects: true, memorySearch: true, runPendingApp: true, opsDoor: true,
  });
  const later = late.ports;
  // The door as a build of a management agent opens it: the one listener, built further down with its handlers.
  const opsDoorForBuilds: OpsDoor = { open: (machine) => later.opsDoor.open(machine) };
  const disownPauseOnStop = (id: string) => later.budgets.disownPauseOnStop(id);
  // An agent's sessions read and cached, "last active" and the unread mark:
  // the conversations service (orchestrator/conversation/; its routes and
  // section are further down). Built before the agent lifecycle, whose list
  // and sweeps read it.
  const conversations = createConversations({ store, providerFor });
  // `lastActivityFor`: what the home screen's Activity order goes by (a conversation, a line on its timeline, or its creation).
  const { readSessions, newestActivity, lastActiveFor, activityEvidence, unreadFor, lastActivityFor } = conversations;
  /**
   * Which local models are resident right now, per model server, kept 15
   * seconds; one question at a time per server (src/orchestrator/sources/warmModels.ts).
   */
  const warmLocalModels = createWarmLocalModels();
  // Every tag on a host that is the fleet default's image, cached
  // (orchestrator/lifecycle/defaultAliases.ts), and a container's restarts by
  // Docker's policy noted in its Setup log (selfRestarts.ts): the agent list's.
  const defaultAliasesFor = createDefaultAliases({ providerFor, defaultBase: fleetDefaultImage() });
  const noteSelfRestart = createSelfRestarts({ trace });
  const activity = createRecordActivity();
  const { isArchiving, archivingNow } = activity;
  // The checks a by-id route makes before it acts (src/api/agentChecks.ts):
  // who may see or change the agent, gone, moved away, under a long
  // operation, busy, or not running.
  const checks = createAgentChecks({ store, isArchiving });
  const { ownedAgent, visibleAgent, agentGone, ownsLocalHost, movedAway, operationRefuses, refuseAgentWork, heldOnDocker, runningAgent } = checks;
  const browsers = createBrowserSweep({ store, providerFor, trace, warn: (detail, msg) => { app.log.warn(detail, msg); } });
  const lifecycleStop = createLifecycleStop();
  shutdown.stopServices({ lifecycle: lifecycleStop });
  const { queue, rebuilds } = buildRebuildServices({
    lifecycleStop, shutdown, store, operations, secrets, providerFor, trace, channel: deps.channel, deleting: (id) => activity.isDeleting(id),
    browsersNow: (id) => browsers.browsersNow(id), runPendingApp: (id, opts) => later.runPendingApp(id, opts),
    activityEvidence: (a) => activityEvidence(a), embedder: () => later.memorySearch.forProvision, opsDoor: opsDoorForBuilds,
    switchPendingFor: (a) => later.memorySearch.switchPendingFor(a), sweepEveryMs: intervals.rebuild,
    warn: (detail, msg) => { app.log.warn(detail, msg); }, logError: (detail, msg) => { app.log.error(detail, msg); },
  });
  const { kickProvision, provisionWhenFree, kickRebuild, oweRebuild, rebuildOrOwe, inFlight, isInFlight, rebuildPending } = queue;
  const { rebuildNeedOf } = rebuilds;

  // How the app is reached (orchestrator/reach/reach.ts; its section is with
  // the accounts service): its addresses and the tailnet probe's timers.
  const reach = createReach({
    shutdown,
    publicUrl: () => deps.publicUrl,
    port: deps.mainPort ?? envSettings.appPort.read,
    mainAddresses: () => app.addresses(),
    proxyPort: () => proxyPort(),
    proxyListener: () => proxyListenerState(),
    envPath,
    signinLinkAudience: () => signinLinkAudience(),
    publicStatus: () => sessions.publicAccess?.status(),
    refreshOn: intervals.sweepsOn,
    trace,
    warn: (detail, msg) => app.log.warn(detail, msg),
    authMode: () => deps.authMode,
    countLocalAccounts: () => store.countLocalAccounts(),
    localAccountsOn,
    loopbackIsRemote: deps.loopbackIsRemote ?? loopbackIsRemote,
    rebuildsAtOnce: () => queue.atOnce(),
  });
  shutdown.stopServices({ reach });
  // Every feature that makes a link reads these two (one copy, the service's; on the context too).
  const { appUrl: appUrlFor, linkUrl: linkUrlFor } = reach.address;

  const { files, docsSync, definition } = buildFileServices({
    store, providerFor, trace, agentGone, isArchiving: (id) => isArchiving(id), fileMaxBytes: FILE_MAX_BYTES,
    shutdown, stopped: routesStop.signal,
  });
  const { withAgentsMdTurn, withCoreFilesTurn, freshRunning } = files.turns;
  const { syncDocsHeld } = docsSync;

  const bootUpWait: UpWait = { tries: UP_TRIES, everyMs: upEveryMs(), sleep: (ms) => shutdown.sleep(ms), stopped: () => routesStop.signal.aborted };

  // Start, restore and wake use the same hooks after the runtime comes up.
  const afterStart = createAfterStart({
    store, secrets, providerFor, trace, syncDocsHeld, isInFlight, stopped: routesStop.signal,
    browsersNow: (id) => later.startEffects.browsersNow(id),
    limitsCheck: (opts) => later.startEffects.limitsCheck(opts),
    syncConsoleWhenUp: (id, opts) => later.startEffects.syncConsoleWhenUp(id, opts),
    connSyncDeps: (hostId) => later.startEffects.connSyncDeps(hostId),
    runWaitingApp: (id) => later.runPendingApp(id, { failedToo: false }), upPollMs: intervals.upPoll,
    warn: (detail, event) => { app.log.warn(detail, event); },
  });
  const { clearPinsWhenUp, startHooksFor } = afterStart;

  // ---- classes, models and limits (HB-0807) ---------------------------------
  // What each agent runs on, and how a change of it reaches the agent: the
  // agent settings service (orchestrator/lifecycle/agentSettings.ts) owns the
  // queues, the holds and the turns. Its routes are in classRoutes.ts and
  // modelRoutes.ts; the routes still here reach it through these names.
  const settingsWait = createSettingsWait();
  const limits = createMemoryLimits({ store, providerFor, trace, withAgentsMdTurn, inFlight, upWait: settingsWait.upWait });
  const settings = createAgentSettings({
    shutdown, store, providerFor, trace, agentGone, withAgentsMdTurn,
    warn: (detail, event) => { app.log.warn(detail, event); },
    inFlight,
    // A budget's switch to a cheaper model the boot's write could not put on
    // (HB-1404) is reported through the usage service, including deferred live requests.
    owedRefused: (id, ask, how) => later.budgets.cheaperRefused(id, ask, how),
  }, settingsWait, limits);
  shutdown.stopServices({ settings });
  const { applyModelToRuntime, imagePinCheck, subscriptionRuntimeProblem, finalModelCheck } = settings.models;
  const { inLimitsTurn, applyCurrentLimits, tellMemoryBudget, setMemoryCap, setSwapAllowance } = limits;
  const { detachClassIfDrifted } = settings.classes;
  const { withSourceHold } = settings.sourceHolds;
  // An agent's file ceiling on each of its chat apps, set live in its limits
  // turn (orchestrator/lifecycle/filesCap.ts): PATCH, a fleet default and the
  // schedules' quick pass ask it.
  const applyFilesCap = createFilesCap({ store, providerFor, trace, inLimitsTurn });

  // ---- AI sources (HB-0808) -------------------------------------------------
  // Agents moved onto a source in bulk, a default model applied to the agents
  // on one, and what a source can switch between: the AI sources service
  // (orchestrator/sources/aiSources.ts), and a source's own changes its `changes`
  // (sourceChanges.ts, HB-1621). Its routes are in aiSourceRoutes.ts.
  const historyPort = createMemoryHistoryPort();
  const sources = createAiSources({
    store, providerFor, trace, agentGone, kickRebuild, oweRebuild,
    // A source switch and Recover context reserve the same recovery slot.
    recoverAfterRebuild: (id) => historyPort.ports.history.afterRebuild(id),
    secretOf: (ref) => secrets.get(ref),
    models: settings.models,
    detachClassIfDrifted, withSourceHold,
  });
  const sourceChanges = createSourceChanges({ store, keys: secrets, pushModelList: (profileId) => settings.models.pushModelList(profileId) });

  const agentView = createAgentView({
    store, providerFor,
    modelWaitingForImage: (agentId) => settings.classes.modelWaitingForImage(agentId),
    archivingNow: (id) => archivingNow(id),
  });
  const { publicAgent, peersNotInstalled, swapViewOf } = agentView;
  // How Hatchabot reaches an owner personally (orchestrator/ops/ownerNotes.ts):
  // their own chat on any app, and the notes on their phone through their
  // management agent's own bot, over the channels' connectors.
  const chatConnectors = createChatConnectors(deps.connectors);
  const ownerNotes = createOwnerNotes({
    store, secrets, pushFetch: deps.pushFetch,
    connectorFor: chatConnectors.connectorFor, appUrl: () => appUrlFor(), log: (event, detail) => app.log.info(detail, event),
  });
  const { ownerChat, tellUsageSpike, opsPush, taskNotePush, ownerNoteReach } = ownerNotes;

  // ---- channels and pairing (HB-0808) ----------------------------------------
  // Telegram, Discord and Slack: an agent's bots, and the people knocking on
  // them. The channels service (orchestrator/channels/channels.ts) owns the
  // bot-name and knock caches and the timers (the bot names owed, the pairing
  // sweep). Its routes are in channelRoutes.ts; the routes still here reach
  // it through these names.
  const channels = createChannels({
    shutdown, store, secrets, providerFor, trace,
    channel: deps.channel,
    connectors: deps.connectors,
    // A rebuild owed on the record of an agent stopped for a bot handover (chatBots.ts owedAfterHandover,
    // HB-0830). Not said on its timeline: the handover's own lines say what happened.
    oweRebuild: (agentId) => { oweRebuild(agentId, () => {}); },
    nameRetryMs: intervals.nameRetry,
    // Telegram's Bot API read at each call, as the routes read it per request before HB-1621 (a test's
    // stand-in, or the global fetch as it is then).
    telegramFetch,
    // Only the pairing sweep sends this note, starting a minute after boot.
    opsPush: { waiting: (ownerId, headline, detail, opts) => ownerNotes.opsPush.waiting(ownerId, headline, detail, opts) },
    knockCacheMs: intervals.knockCache,
    sweepEveryMs: intervals.pairing,
    // The bot changes and a knock let in (botChanges.ts, pairingChanges.ts):
    // an archive under way refuses one, a deleted agent gets nothing more
    // stored, and the rebuild a change asks for is the agent lifecycle's (above).
    isArchiving: (agentId) => isArchiving(agentId),
    agentGone,
    rebuildOrOwe: (was, opts) => rebuildOrOwe(was, opts),
    kickRebuild: (agentId, opts) => kickRebuild(agentId, opts),
    warn: (detail, msg) => { app.log.warn(detail, msg); },
    error: (detail, msg) => { app.log.error(detail, msg); },
  }, chatConnectors);
  shutdown.stopServices({ channels });
  const { connectorFor, renameChannelBot, forgetBotName } = channels.bots;
  // ---- backups, snapshots and restores (HB-0808) ----------------------------
  // An agent's snapshots, the backup sets and a restore from one, recovery
  // readiness and the restore drills: the backups service
  // (orchestrator/backups/backups.ts) owns the drill schedule's timer. Its
  // routes are in backupRoutes.ts.
  const backups = createBackups({
    store, operations, secrets, providerFor, trace, agentGone, withCoreFilesTurn,
    channel: deps.channel,
    embedder: () => later.memorySearch.forProvision,
    opsDoor: opsDoorForBuilds,
    afterStart: (agentId) => startHooksFor(agentId),
    inFlight: isInFlight,
    rebuildPending,
    isArchiving,
    warn: (detail, event) => { app.log.warn(detail, event); },
    drillSweepEveryMs: intervals.restoreDrill,
  });
  shutdown.stopServices({ backups });

  const apps = createAppsAndSources({
    store, operations, secrets, providerFor, trace, agentGone, withAgentsMdTurn, channel: deps.channel,
    appGit: deps.appGit ?? hostGit, appCacheDir: join(databaseDir(), 'app-sources'),
    warn: (detail, event) => { app.log.warn(detail, event); },
    syncDocsHeld: (a, provider) => syncDocsHeld(a, provider), stopped: routesStop.signal,
  });
  const { runPendingApp, appDeps } = apps.installed;
  late.fill('runPendingApp', (id, opts) => apps.installed.runPendingApp(id, opts));

  // ---- the console and the browser panel (HB-0808) --------------------------
  // Who may reach which agent's OpenClaw console and what ends it, each
  // agent's own browser, and "Sign in to a site": the service
  // (orchestrator/console/consoles.ts) owns the console handshakes and
  // sockets, the verified image cache, open panels and sweeps. Members and
  // web chat bring a gateway in step through this service, and a
  // start, wake or rebuild sweeps the agent's browser.
  const consoles = createConsoles({
    shutdown, store, providerFor, trace,
    consoleImageCacheRoot: deps.consoleImageCacheRoot, providers: deps.providers,
    // The hibernation's named port (built further down); called only when a console wakes a sleeping agent.
    ensureAwake: (agent, why) => later.hibernation.ensureAwake(agent, why),
    ...createConsoleSessionReaders(sessions),
    warn: (detail, event) => { app.log.warn(detail, event); },
    browserSweepEveryMs: intervals.browsers,
  }, browsers);
  const stopConsoles = shutdown.stopServiceOnce('consoles', consoles);
  const { consoleAccess } = consoles.gateway;

  // ---- machines, runners and images (HB-0808) ------------------------------
  // This machine and its runners, Install image, live CPU and memory, and the
  // runtime images: the machines service (orchestrator/machines/machines.ts)
  // owns the image copies, the stats cache, the builds' state and the base
  // build's ceiling. Its routes are in machineRoutes.ts and imageRoutes.ts.
  // An agent's page reads its peak and cap hits from it.
  const opsTurns = createOpsTurns(() => store.listAllActiveAgents(), providerFor, (id) => { conversations.forget(id); },
    (detail, event) => { app.log.info(detail, event); });
  const machines = createMachines({
    store, operations, providerFor, trace,
    disownPauseOnStop,
    removing: (hostId) => hostProviders.removing(hostId),
    beginRemoval: (hostId) => hostProviders.beginRemoval(hostId),
    embedderOf: (hostId) => later.memorySearch.forRemoval(hostId),
    forgetEmbedder: (hostId) => { later.memorySearch.forget(hostId); },
    // Each one's console tunnels end with it: they held a connection to the removed runner until Hatchabot stopped (HB-1030).
    forgetProviders: (hostId) => { hostProviders.forget(hostId); },
    // The fleet's default runtime image; build logs live beside the database (envCompat.ts).
    defaultBase: fleetDefaultImage(),
    dataDir: databaseDir(),
    notify: (ownerId, body) => opsTurns.notifier.notify(ownerId, body),
    log: { info: (detail, msg) => { app.log.info(detail, msg); }, error: (detail, msg) => { app.log.error(detail, msg); } },
    buildImage: deps.buildImage,
    buildBase: deps.buildBase,
    openclawDistTags: deps.openclawDistTags,
    sharedMemorySearchOn: () => later.memorySearch.sharedSearchOn(),
  });
  shutdown.stopServices({ machines });

  // ---- members, invites and web chat (HB-0808) -----------------------------
  // Who may use an agent besides its owner, and how they come to: invites and
  // joining by one, the members, sharing for web chat. The service
  // (orchestrator/members/membersAndInvites.ts) has no state and no timer; it
  // keeps the gateway's list of people in step (consoleAccess, above) and
  // shuts the door through the channels service. Its routes are in
  // memberRoutes.ts.
  const members = createMembersAndInvites({
    store, secrets, providerFor, trace,
    authMode: () => deps.authMode,
    localAccountsOn,
    consoleAccess,
    restDoor: async (agent) => { await channels.knocks.restDoor(agent); },
    forgetKnocks: (agentId) => channels.knocks.forgetKnocks(agentId),
    // Told on the owner's phone (the owner notes', above: called only once an invitee's window has lapsed).
    opsPush: { waiting: (ownerId, headline, detail) => opsPush.waiting(ownerId, headline, detail) },
    // A join to a sleeping agent wakes it (the hibernation's named port, built further down: called only after a join).
    wake: (agent, why) => later.hibernation.ensureAwake(agent, why),
    telegramFetch,
    logError: (detail, msg) => { app.log.error(detail, msg); },
  });

  const power = createPower({
    store, providerFor, trace, kickRebuild: (id, start) => queue.kickRebuild(id, { acceptStart: start.acceptStart, atTurn: start.atTurn, pause: start.pause, keepImage: start.keepImage }), isInFlight, rebuildNeedOf, isArchiving, peersNotInstalled,
    inLimitsTurn: (id, fn) => limits.inLimitsTurn(id, fn), applyCurrentLimits: (id) => limits.applyCurrentLimits(id),
    tellMemoryBudget: (id) => limits.tellMemoryBudget(id), clearPinsWhenUp: (a) => afterStart.clearPinsWhenUp(a),
    disownPauseOnStop, hibernateDeps: () => later.hibernation.deps,
  });
  lifecycleStop.add({ power });

  // ---- usage, costs and budgets (HB-0808) ----------------------------------
  // The usage pass and what follows it (the model-change guard, the token
  // steward, the spike warnings, the budget pass), a paused agent's replies,
  // the cost badges and Recommended: the usage and budgets service
  // (orchestrator/usage/usageAndBudgets.ts) owns the passes, the cost cache
  // and the three timers. Its routes are in usageRoutes.ts. A Stop by a
  // person (and a runner's removal) disowns a budget's pause through it,
  // and the agent list shows the machine's budget on the manager's tile.
  const usage = createUsageAndBudgets({
    shutdown, store, secrets, providerFor, trace,
    // The owner notes (above); called only by a pass or a request.
    tell: (ownerId, agent, text) => tellUsageSpike(ownerId, agent, text),
    chatReaches: ownerNotes.chatReaches,
    push: (ownerId, headline, detail) => void opsPush.waiting(ownerId, headline, detail),
    startStopped: (agent, opts) => power.startStopped(agent, { authorized: opts.authorized, pause: opts.pause }),
    // An owner's Start a restart cut off that a budget pass finds took: what follows a start (HB-1756).
    afterStart: deps.markedRunning ?? startHooksFor, settledWithoutMark: deps.settledWithoutMark,
    secretOf: (ref) => secrets.get(ref),
    inFlight: isInFlight,
    applyModelToRuntime, subscriptionRuntimeProblem, cappedModelOf, syncContextCap,
    log: { info: (detail, msg) => { app.log.info(detail, msg); }, warn: (detail, msg) => { app.log.warn(detail, msg); } },
    warn: (detail, msg) => { app.log.warn(detail, msg); },
    // Off in tests, as before; HATCHABOT_USAGE_SAMPLE_MS=0 turns the pass off.
    sampleEveryMs: intervals.usageSample,
    pausedReplyEveryMs: intervals.pausedReply,
  });
  shutdown.stopServices({ usage });
  late.fill('budgets', {
    cheaperRefused: (id, ask, how) => usage.budgets.cheaperRefused(id, ask, how),
    disownPauseOnStop: (id) => usage.budgets.disownPauseOnStop(id),
  });

  const transferDeps: TransfersDeps = {
    store, operations, secrets, providerFor, trace, agentGone, kickProvision,
    dbPath: deps.dbPath, channel: deps.channel,
    embedder: () => later.memorySearch.forProvision,
    isInFlight,
    rebuildPending,
    peerFetch: deps.peerFetch,
    verifyImportedToken: deps.verifyImportedToken,
    forgetAgent: (agentId) => settings.forgetAgent(agentId),
    notify: (ownerId, body) => opsTurns.notifier.notify(ownerId, body),
    logError: (detail, msg) => { app.log.error(detail, msg); },
    withCoreFilesTurn,
    // A move, an import or an adopt that leaves its agent running: what follows a start (HB-1756).
    afterStart: (agentId) => startHooksFor(agentId),
  };
  // The schedule needs the same outstanding adopts as the later transfer service.
  const adopts = createAdopts(transferDeps);

  // ---- scheduled tasks (HB-0808) --------------------------------------------
  // An agent's tasks, the passes that point them where their results go and
  // tell the owner of a finished run they asked about, and the permission to
  // run event-triggered tasks: the schedules service
  // (orchestrator/schedules/schedules.ts) owns the quick pass's memory, the
  // permission's queue and the passes' three timers. Its routes are in
  // scheduleRoutes.ts; PATCH /v1/agents/:id writes the permission through it.
  const schedules = createSchedules({
    shutdown, store, providerFor, trace, agentGone, oweRebuild,
    // The owner notes (above); called only by a request or a pass.
    noteReach: ownerNoteReach,
    taskNotePush: { waiting: (ownerId, headline, detail, opts) => taskNotePush.waiting(ownerId, headline, detail, opts) },
    appUrl: () => appUrlFor(),
    applyFilesCap: (a, kind) => applyFilesCap(a, kind),
    finishDeferredAdopts: () => adopts.finishDeferredAdopts(),
    warn: (detail, msg) => { app.log.warn(detail, msg); },
    sweepsOn: intervals.sweepsOn,
  });
  shutdown.stopServices({ schedules });
  const { applyCronTriggers } = schedules.triggers;

  // ---- Google connections and what each agent can reach (HB-0808) ----------
  // The installation's OAuth client and the consent round-trip, the vault and
  // which agent holds which account, a new client secret delivered (and the
  // pass every ten minutes for what is still owed), and Verify now: the
  // Google connections and access service
  // (orchestrator/google/connectionsAndAccess.ts) owns the consent states,
  // the deletes under way, the secret's back-offs, the verifications under
  // way and the pass's timer. Its routes are in googleRoutes.ts. A start or
  // wake syncs an agent's accounts and looks at what it can reach through
  // `connSyncDeps`.
  const google = createConnectionsAndAccess({
    shutdown, store, secrets, providerFor, trace,
    oauthFetch: deps.oauthFetch ?? fetch,
    // The docs sync (above); called only after an attach, a detach or a first import.
    syncDocsHeld: (agent, provider) => syncDocsHeld(agent, provider),
    warn: (detail, msg) => { app.log.warn(detail, msg); },
    // Off in tests, as before.
    sweepEveryMs: intervals.google,
    // The owner's own chat (`ownerChat`, the owner notes', above; read when a pass gives up on a revoke).
    tellOwner: (ownerId, text) => tellOwner(ownerChat, ownerId, '', text),
  });
  shutdown.stopServices({ google });

  // ---- the Hatchabot agent (HB-0808) ----------------------------------------
  // The account's management agent: made once, a turn in its own
  // conversation and the notes posted there, asking it which agents to add,
  // who may use its door, the operator's profile pushed into the running
  // agents, and the check of its tool lockdown every ten minutes: the
  // Hatchabot agent service (orchestrator/ops/hatchabotAgent.ts) owns the
  // doormen's addresses, the profile pushes' chain and the check's timer. Its
  // routes are in opsAgentRoutes.ts; the door's handlers (createOpsDoorHandlers), a build's
  // end, a confirmed card and an adopt reach it through these names.
  const hatchabotAgent = createHatchabotAgent({
    shutdown, store, providerFor, trace,
    // The conversations service (above); called only by a turn, a request or a push.
    forgetSessions: (agentId) => { conversations.forget(agentId); },
    openDoor: (machine) => later.opsDoor.open(machine),
    loopbackDoorman: (ip) => later.opsDoor.loopbackDoorman(ip, deps.dockerEnv),
    unjailedOk: () => unjailedOpsAllowed(deps.allowUnjailedOps),
    defaultBase: fleetDefaultImage(),
    imageTagOk: (tag) => IMAGE_TAG_RE.test(tag),
    kickProvision: (agentId) => kickProvision(agentId),
    syncDocsHeld: (a) => syncDocsHeld(a),
    log: { info: (detail, msg) => { app.log.info(detail, msg); }, warn: (detail, msg) => { app.log.warn(detail, msg); } },
    driftEveryMs: intervals.opsDrift,
  }, opsTurns);
  shutdown.stopServices({ hatchabotAgent });
  const { notifier: opsNotifier, peerOk: opsPeerOk } = hatchabotAgent;

  // ---- Report a problem (HB-0808, docs/field-reports.md) --------------------
  // The facts a report carries, what a public report must not carry, the
  // drafts, the known problems and the installed source: the Report a
  // problem service (orchestrator/diagnostics/problemReports.ts). No state
  // and no timer. Its routes are in problemReportRoutes.ts.
  const problemReports = createProblemReports({
    store, secrets, providerFor,
    appDir: resolve(import.meta.dirname, '..', '..'),
    version: reportVersion(deps.appVersion ?? APP_VERSION),
    reportDoctor: deps.reportDoctor,
    addressHosts: () => reportAddressHosts(deps.publicUrl),
  });

  // ---- health, logs and events (HB-0808) -------------------------------------
  // An agent's live health, its event trail and Activity, the security
  // posture, the limits check and each agent's storage: the health service
  // (orchestrator/health/healthChecks.ts) owns what the limits check has
  // said and its two timers. Its routes are in healthRoutes.ts; a start or
  // wake checks that agent's limits through `limitsCheck`.
  const health = createHealthChecks({
    shutdown, store, secrets, providerFor, trace, inLimitsTurn,
    inFlight: isInFlight,
    limitsCheckFile: intervals.limitsCheckFile,
    warn: (detail, msg) => { app.log.warn(detail, msg); },
    // Off in tests, as before: the first check 45 s after the start, then every ten minutes.
    limitsTimers: intervals.limits,
  });
  shutdown.stopServices({ health });

  late.fill('startEffects', {
    browsersNow: (id) => consoles.browsers.browsersNow(id),
    limitsCheck: (opts) => health.limitsCheck(opts),
    syncConsoleWhenUp: (agentId, opts) => consoles.gateway.consoleAccess.syncWhenUp(agentId, opts),
    connSyncDeps: (hostId) => google.connSyncDeps(hostId),
  });

  // ---- moves, import and export (HB-0808 step 12) ---------------------------
  // An agent moved to another machine or another Hatchabot, the whole agent
  // as a file and back, a template and back, clone and derive, sharing in
  // the app, and what was made outside Hatchabot brought in: the moves,
  // import and export service (orchestrator/transfer/transfers.ts) owns the
  // deferred adopts' memory; no timer. Its routes are in transferRoutes.ts
  // and adoptRoutes.ts; the schedules' quick pass gives the deferred adopts
  // their turn.
  const transfers = createTransfers(transferDeps, adopts);

  // ---- keys, web search and the machine's defaults (HB-0808 step 15) --------
  // The fleet's Gemini and Brave keys, which search the fleet uses (the one
  // search watch and its ten-minute tick) and Defaults for this machine: the
  // machine settings service (orchestrator/settings/machineSettings.ts). Its
  // routes are in machineSettingsRoutes.ts; the manager's own search
  // (the door's opsWeb, createOpsDoorHandlers below) reads the watch.
  const machineSettings = createMachineSettings({
    shutdown, store, secrets, providerFor, trace, isBusy: reservationBlocksWork, inLimitsTurn,
    notify: ownerNotes.notifyMachineOwner,
    info: (event, detail) => app.log.info(detail, event),
    warn: (detail, msg) => app.log.warn(detail, msg),
    searchFetch: deps.searchFetch,
    checkEveryMs: intervals.searchCheck,
    // Not under VITEST, as before (NODE_ENV=test alone keeps it).
    tickEveryMs: intervals.searchTick,
    recheckOn: intervals.searchRecheckOn,
    // The docs sync and the files cap (above); read when a default is set.
    syncDocsHeld: (a) => syncDocsHeld(a),
    applyFilesCap: (a, kind) => applyFilesCap(a, kind),
    embedder: () => later.memorySearch.local,
  });
  shutdown.stopServices({ machineSettings });
  const { watch: searchWatch } = machineSettings.search;

  // ---- the management agents' door (HB-1654) ---------------------------------
  // One listener, built with the handlers it answers with (src/ops/opsServer.ts
  // createOpsListener; the handlers are api/ops/mgmtChat.ts's): the boot opens
  // it when a management agent exists (index.ts), making one opens it
  // (`openDoor`, above) and a build of one opens it (`opsDoorForBuilds`). Each
  // hands it the machine, and the door reads where to listen (opsDoorCandidates):
  // the first to open it decides for all (HB-1716).
  const mgmtCards = createMgmtCards({ store });
  const opsDoor = late.fill('opsDoor', createOpsListener(createOpsDoorHandlers(app, {
    shutdown, store, cards: mgmtCards, secrets, opsPeerOk,
    pushOps: (ownerId, headline, detail) => void opsPush.waiting(ownerId, headline, detail),
    opsWeb: {
      braveKey: machineSettings.search.activeBraveKey,
      onBraveFailed: () => searchWatch.nudge(),
      onSearched: (provider) => { machineSettings.search.hatchabotAgentSearched(provider); },
    },
  })));

  // ---- long changes in the background (operations.ts, phase 3) -------------
  // A long change answers 202 { operation } and goes on behind the answer;
  // `?wait=1` keeps the old answer (src/api/operationReplies.ts).
  const operationReplies = createOperationReplies({ store, publicAgent, warn: (detail, event) => { app.log.warn(detail, event); } });

  // ---- curated skills and browser voice (HB-0808 step 13) ------------------
  // The skills service (orchestrator/skills/skills.ts) owns the practice
  // cooldown and the coalesced status reads; a skill file changed or
  // practised takes the agent's core-files turn (`files`, above). The voice
  // service (orchestrator/voice/agentVoice.ts) has no state. Their routes are
  // in skillRoutes.ts and voiceRoutes.ts.
  const skills = createSkills({ store, providerFor, trace, agentGone, isArchiving, oweRebuild, withCoreFilesTurn });
  shutdown.stopServices({ skills });
  const voice = createAgentVoice({ store, providerFor, trace, agentGone, isArchiving });
  const memorySearch = createMemorySearch({
    shutdown, store, secrets, providerFor, trace, dataDir: databaseDir(), defaultBase: fleetDefaultImage(),
    isInFlight, lastActiveFor: (a) => lastActiveFor(a), kickRebuild,
    warn: (detail, msg) => app.log.warn(detail, msg),
  });
  shutdown.stopServices({ memorySearch });
  late.fill('memorySearch', memorySearch);
  const { forProvision: embedderForProvision } = memorySearch;
  const { consults, memory } = buildMemoryServices({
    shutdown, store, secrets, providerFor, trace, agentGone,
    rebuilds: store,
    warn: (detail, msg) => app.log.warn(detail, msg),
    ensureAwake: (agent, why) => later.hibernation.ensureAwake(agent, why),
    forgetSessions: (id) => conversations.forget(id), unreadFor, unreadNow: (agent, ownerId) => conversations.unreadNow(agent, ownerId),
    tell: (ownerId, agent, text) => tellUsageSpike(ownerId, agent, text), inFlight, withCoreFilesTurn, freshRunning, ...consultLimitsFromEnv(), askTimeoutMs: askTimeoutFromEnv(),
  }, historyPort);

  const agentSecrets = createAgentSecrets({ store, secrets, trace, agentGone, channel: deps.channel, provisionWhenFree, telegramFetch: deps.oauthFetch });
  // ---- the home screen and the model steward's reads (HB-0808 step 15, part C) --
  // The home screen service (orchestrator/homeScreen/homeScreen.ts): the
  // order and groups, icons (with their two locks) and planned agents. Its
  // icons ask the owner's management AI through its completer (mgmtLlm.ts
  // is the API layer's: `iconCompleterFor`).
  const homeScreen = createHomeScreen({
    store, lastActiveFor: lastActivityFor,
    completer: iconCompleterFor(store, { secrets, apiComplete: deps.mgmtLlmComplete, cliComplete: deps.mgmtCliComplete }),
  });
  // The model changes service (orchestrator/usage/modelChanges.ts): the
  // model options and the model-change ledger, the ledger's start-up, and
  // what a change writes in it; who made a request's change and how is read
  // from the request (src/api/usage/requestLedger.ts).
  const modelChanges = createModelChanges({
    store, providerFor, trace, syncContextCap,
    log: { info: (detail, msg) => app.log.info(detail, msg), warn: (detail, msg) => app.log.warn(detail, msg) },
  });
  const requestLedger = createRequestLedger({ store, ledger: modelChanges });
  const { ledgerMeta, recordLedger, ledgered } = requestLedger;

  // ---- how the app is reached, and accounts (HB-0808 step 15 part B) --------
  // The app's addresses (the one shown, the one links are made for, and the
  // tailnet probe's two timers), Tailscale's setup and the app's config: the
  // reach service (orchestrator/reach/reach.ts). Switching to accounts,
  // "Forgot password?" by Telegram (its throttles), the CLI tokens and the
  // people roster: the accounts service (orchestrator/accounts/accounts.ts).
  // Their routes are in tailscaleRoutes.ts, configRoutes.ts, accountsRoutes.ts
  // and pageRoutes.ts. Owner notes and schedules also use the reach service's address.
  const accounts = createAccounts({
    security: deps.security ?? createSecurity({ store: store.accounts }),
    store, secrets, providerFor, trace,
    warn: (detail, msg) => app.log.warn(detail, msg),
    authMode: () => deps.authMode,
    envPath,
    hashPassword: (password) => hashPassword(password),
    newRecoveryCode, normalizeRecoveryCode,
    ...(deps.restart ?? serviceRestart(shutdown)),
    appUrlFor, linkUrlFor,
    connectorFor,
    telegramFetch: () => telegramFetch,
  });
  shutdown.stopServices({ accounts });

  // An agent's own settings changed (PATCH /v1/agents/:id; HB-0825): its
  // checks, its holds and its one transaction, and what follows from it.
  // No state, no timer.
  const agentEdits = createAgentEdits({
    withCoreFilesTurn,
    store, secrets, imagePinCheck, finalModelCheck,
    searchServiceOn: memorySearch.sharedSearchOn,
    trace, providerFor, channel: deps.channel, agentGone,
    telegramFetch: deps.oauthFetch,
    withSourceHold, inLimitsTurn, applyCurrentLimits, setMemoryCap, setSwapAllowance, tellMemoryBudget, detachClassIfDrifted,
    oweRebuild, rebuildOrOwe, applyCronTriggers,
    applyFilesCap: (a) => applyFilesCap(a),
    forgetBotName, connectorFor, renameChannelBot,
    view: (a, extra) => publicAgent(a, extra),
  });

  // ---- hibernation (HB-1619) -------------------------------------------------
  // Is anything at work on an agent: one answer for every notion of busy
  // (orchestrator/coordination/agentWork.ts, HB-1622). The hibernation service
  // (orchestrator/lifecycle/hibernation.ts): what hibernate.ts is handed, a
  // sleeper woken for whoever wants it now (`ensureAwake`), and the idle
  // sweep's and the wake poll's timers.
  const agentBusy = createHibernationCheck({
    store,
    turnInFlight: (id) => consults.turns.inFlight(id),
    recovering: (id) => memory.history.recovering(id),
    queued: (id) => isInFlight(id),
    webChatTurn: (id) => webChatTurns.busy(id),
  });
  const hibernation = createHibernation({
    shutdown, store, secrets, providerFor, trace, agentBusy,
    settle: (id) => memory.history.settle(id),
    afterUp: (a) => clearPinsWhenUp(a),
    tellMemoryBudget, inLimitsTurn, applyCurrentLimits: (agentId) => applyCurrentLimits(agentId),
    kickRebuild: (agentId, opts) => queue.kickRebuild(agentId, opts), inFlight, rebuildNeedOf,
    readSessions, newestActivity,
    fetchImpl: deps.oauthFetch,
    warn: (detail, msg) => { app.log.warn(detail, msg); },
    sweepsOn: intervals.sweepsOn,
  });
  shutdown.stopServices({ hibernation });
  const { ensureAwake } = hibernation;
  late.fill('hibernation', hibernation);
  // Once per boot, a minute after the start, the running fleet's sessions
  // pinned to a runtime the config no longer names (runtimePins.ts); off
  // under test, and its timer cleared by stop().
  const bootPinSweep = createBootPinSweep({
    shutdown, store, providerFor, trace, warn: (detail, msg) => { app.log.warn(detail, msg); },
    delayMs: intervals.pinSweepDelay,
  });
  shutdown.stopServices({ bootPinSweep });
  // ---- operations (orchestrator/coordination/operations.ts) -----------------------------
  // Long changes recorded on disk as they go. A restart in the middle is
  // settled by resumeOperations (index.ts, at boot); one the machine cannot
  // settle by itself is held, and its owner chooses here.
  const operationsResume = createOperationsResume({
    withCoreFilesTurn,
    store, operations, secrets, channel: deps.channel, embedder: embedderForProvision, opsDoor, peerFetch: deps.peerFetch,
    providerFor, trace, kickRebuild, resumeBaseBuild: machines.images.resumeBaseBuild,
    // The memory service's recovery a source switch chains after its rebuild (HB-0832, HB-1445).
    afterRebuild: (id, done, opId) => memory.history.afterRebuild(id, done, opId),
    appDepsOf: appDeps,
    tellOwner: (ownerId, agentId, text) => tellOwner(ownerChat, ownerId, agentId, text),
    afterStart: startHooksFor,
    startStopped: (agent, opts) => power.startStopped(agent, opts),
    isInFlight,
    // An archive's Discord and Slack bots parked (the channels service's bot changes).
    parkOtherChannels: (agent, elsewhere) => channels.changes.parkArchivedChannels(agent, elsewhere),
  });
  const records = createAgentRecords({
    store, operations, secrets, providerFor, trace, channel: deps.channel,
    kickProvision: (id, opts) => queue.kickProvision(id, opts), provisionWhenFree: (id) => queue.provisionWhenFree(id),
    inFlight, callOff: queue.callOff,
    logError: (detail, msg) => { app.log.error(detail, msg); },
    warn: (detail, msg) => { app.log.warn(detail, msg); },
    hostGoing: (hostId) => hostRemovalRefusal(hostProviders, hostId),
    connectorFor: (kind) => channels.bots.connectorFor(kind),
    dmChannelPeople: (agent, kind, secretRef, text) => channels.bots.dmChannelPeople(agent, kind, secretRef, text),
    parkArchivedChannels: (agent) => channels.changes.parkArchivedChannels(agent),
    forgetSettings: (id) => settings.forgetAgent(id),
    forgetConversations: (id) => conversations.forgetAgent(id),
  }, activity);
  const lifecycle = createAgentLifecycle({
    store, providerFor, channel: deps.channel, records, queue, rebuilds, power,
    recoverOperation: (opId, action) => operationsResume.recover(opId, action),
    // The agent list (agentList.ts).
    publicAgent, noteSelfRestart, swapViewOf, defaultAliasesFor,
    conversations,
    warmLocalModels: (baseUrl) => warmLocalModels(baseUrl),
    peakSinceClear: (a, kernelPeak, current) => machines.resources.peakSinceClear(a, kernelPeak, current),
    capHitsSince: (a, raw, startedAt) => machines.resources.capHitsSince(a, raw, startedAt),
    machineBudgetView: (now, viewer) => usage.budgets.machineBudgetView(now, viewer),
  });
  // What a request holds until it answers (src/api/requestHolds.ts): its keys
  // held once, and its place under the agent caps (`capHeld`, `capHolds`: the
  // agent lifecycle service's `lifecycle.capacity`, above), each asked by
  // every path that creates or revives a live agent. A request's holds let go
  // at its onSend, which comes with every answer (HB-0630). No hook is added
  // between the ones above and this one.
  const requestHolds = createRequestHolds({ capacity: lifecycle.capacity, ownsLocalHost });
  const { holdOnce, capProblem, capRowMade } = requestHolds;
  // ---- what handlers share (routeContext.ts) --------------------------------
  // Built once, from the functions above, and handed to each feature file
  // (registerXRoutes(app, ctx)). A feature's own Maps, Sets and timers are not
  // in it: they move with the feature, into its service (HB-0807, HB-0808).
  const ctx: RouteContext = {
    deps, store, secrets,
    runInBackground: (run, opts) => runInBackground(operations, run, opts),
    trace, providerFor,
    ownedAgent, visibleAgent, ownsLocalHost, agentGone, capProblem, capRowMade, publicAgent,
    movedAway, operationRefuses, refuseAgentWork, heldOnDocker, holdOnce,
    isArchiving,
    kickProvision, provisionWhenFree, kickRebuild, oweRebuild, rebuildOrOwe,
    recordLedger, ledgered,
    ...operationReplies,
    // A console request held to its browser session (consoleRoutes.ts): watchConsoleSession, watchConsoleHttp.
    ...consoleSessionWatch(sessions, consoles.gateway),
    // The agent list's (`slowHostUntil`, agentList.ts).
    hostKnownAway: (hostId) => lifecycle.list.hostKnownAway(hostId),
    hostBeingRemoved: (hostId) => hostProviders.removing(hostId),
    // The reach service's (above); localAccountsOn is above too.
    appUrlFor, linkUrlFor,
    localAccountsOn,
    runningAgent,
    ledgerMeta,
    lifecycle, settings, sources: { ...sources, changes: sourceChanges }, channels, botTokenThrottle: throttle, backups, apps, consoles, machines, members, usage, schedules, google, hatchabotAgent, problemReports, health, transfers,
    files, skills, voice, machineSettings, memorySearch, conversations, consults, memory, definition, agentSecrets,
    homeScreen, modelChanges, reach, accounts, agentEdits,
  };

  late.assertFilled();
  factoryStartup.assertComplete();

  const logError = (obj: object, msg: string) => app.log.error(obj, msg);
  const recovery = {
    store, bootUpWait, afterStart, logError,
    resumeMemberAccess: (settledFor: (id: string) => Promise<void>) => resumeMemberAccess(store, providerFor, logError, settledFor),
    settleOwnerStarts: usage.budgets.settleOwnerStarts, recordCutOffPauses: usage.budgets.recordCutOffPauses, resumePendingJoins: members.invites.resumePendingJoins,
    resumeContacts: () => resumeFirstContacts({ store, providerFor, trace, logError }),
    startOperations: operationsResume.start, resumeSettings: settings.resume, resumeKnockDoors: channels.knocks.resumeKnockDoors,
    handoversCutOff: channels.bots.handoversCutOff, resumeDocs: docsSync.resumeOwed,
    resumeAnsweredSteps: lifecycle.queue.resumeAnsweredSteps, runPendingApp,
  };
  const interruptedNotes = { store, providerFor, bootUpWait, notify: opsNotifier.notify, warn: (obj: object, msg: string) => app.log.warn(obj, msg) };
  const publicSwitch = createPublicSwitch(app, sessions.publicAccess, accounts.security, store.publicCleanup, shutdown, opsDoor.binding, deps.listenerProbe);
  const handle: RoutesHandle = {
    recoverPublicAccess: (when, inspected, bindings) => publicSwitch?.recover(when, undefined, inspected, bindings),
    publicBeside: async () => publicSwitch?.beside(),
    /**
     * At boot, before anything is served: waiting app installs from before
     * v2.160.0 move their secret values out of the row (the apps service's,
     * agentApps.ts).
     */
    stashOldPendingSecrets: () => apps.installed.stashOldPendingSecrets(),
    /** At boot, after the first reconcile: settle what the last process left running, and start the agents it marked running (HB-1756). */
    resumeOperations: (marked, restarting, restarted, ownerStartsSettled) => resumeBootOperations(recovery, marked, restarting, restarted, ownerStartsSettled),
    /**
     * At boot (HB-1053): each owner with confirmed changes this restart cut
     * off (markInterruptedConfirms) is told through their management agent,
     * one note in its own conversation once its container is up, as the
     * settings' waits are (afterRestart.ts). A courtesy: a manager not
     * running, not up in time or busy is told nothing, and the cards say it
     * all. Never rejects.
     */
    tellInterruptedConfirms: (cards) => tellInterruptedConfirms(cards, interruptedNotes),
    /** Ask again, every 10 minutes, the questions a held operation is waiting on. */
    startOperationRetryLoop: (intervalMs?: number) => operationsResume.retryLoop(intervalMs, shutdown),
    clientSecretSweep: google.delivery.clientSecretSweep,
    startHooksFor,
    services: { lifecycle, consoles, apps, backups, schedules, health, usage, accounts, memorySearch, hibernation, conversations },
    opsDoor,
    stop: () => shutdown.stop(),
  };
  const mgmtChat: MgmtChatDeps = {
    shutdown, store, cards: mgmtCards, machineOwner: ownsLocalHost,
    notifyOps: (ownerId, body) => void opsNotifier.notify(ownerId, body),
  };
  const webChat: WebChatDeps = {
    store, providerFor, ensureAwake, isBusy: reservationBlocksWork,
    trace: (id) => trace(id),
    inFlight: webChatTurns.inFlight,
    // An owner's ask's time limit, the memory service's too (HATCHABOT_ASK_TIMEOUT_MS).
    timeoutMs: askTimeoutFromEnv(),
    afterTurn: (id) => conversations.forget(id),
  };
  const reachRoutes: Parameters<typeof registerReachRoutes>[1] = { mainPort: deps.mainPort, store, security: accounts.security, secrets, ownsLocalHost, appUrlFor, trace: (e, d) => trace()(e, d), fetchImpl: deps.oauthFetch };
  const page = { webIndexPath: deps.webIndexPath, webJoinPath: deps.webJoinPath, version: deps.appVersion ?? APP_VERSION, appUrl: ctx.appUrlFor };
  return { ctx, handle, acceptProviders, requestHolds, mgmtChat, webChat, sessions, reachRoutes, publicSwitch, shutdown, stopConsoles, page, scripts: createPageScripts(page) };
}

function buildSignInServices(app: FastifyInstance, opts: AuthOptions, env?: NodeJS.ProcessEnv) {
  const changes = createSignIn({ store: opts.store, warn: (detail, msg) => app.log.warn(detail, msg) });
  const verifier = opts.verifier ?? createIdentityVerifier(opts.mode, env);
  const audit = createPublicAccessRecord(app.log, opts.store);
  const guard = createSignInThrottle(audit.failureBurst);
  const consoleEvents = createConsoleSessionEvents();
  return { changes, verifier, audit, guard, consoleEvents };
}

/** Install the public gate around sign-in, before any other routes. */
export async function registerInstallSignIn(app: FastifyInstance, { env, ...opts }: AuthOptions & { env?: NodeJS.ProcessEnv }) {
  const { changes, verifier, audit, guard, consoleEvents } = buildSignInServices(app, opts, env);
  return withSignInAdmission(app, opts.store, async () => {
    await registerSignInPrelude(app, opts.store);
    const publicAccess = registerPublicAccess(app, {
      store: opts.store, secret: opts.secret, mainPort: opts.mainPort, mode: opts.mode ?? 'password', throttle: guard,
      record: audit.record, consoleEvents,
    });
    const principalFromCookieHeader = await registerAuth(app, {
      ...opts, verifier, guard, publicGate: publicAccess, closePublicConsoles: consoleEvents.factorChanged,
    }, changes);
    const sessions = { principalFromCookieHeader, publicAccess, ...openDoor(opts.mode, opts.password) };
    return { verifier, security: changes?.security, sessions };
  });
}

export function registerRoutes(app: FastifyInstance, deps: ApiDeps): Promise<RoutesHandle> {
  return withRouteShutdown(app, deps.shutdown, deps.store, shutdown => startRoutes(app, deps, shutdown));
}

async function startRoutes(app: FastifyInstance, deps: ApiDeps, shutdown: AppShutdown,
  factoryStartup = deps.factoryStartup ?? routeFactoryStartup()): Promise<RoutesHandle> {
  loadHeldTokens(deps.channel, deps.store);
  await registerCompression(app);
  shutdown.assertRunning();
  const services = buildRouteServices(app, deps, shutdown, factoryStartup);
  registerFeatures(app, services);
  shutdown.assertRunning();
  startRouteBackgroundWork(services.ctx.modelChanges, services.ctx.memorySearch);
  services.acceptProviders();
  return services.handle;
}

function registerFeatures(app: FastifyInstance, {
  ctx, requestHolds, mgmtChat, webChat, sessions, reachRoutes, publicSwitch, shutdown, stopConsoles, page, scripts,
}: ReturnType<typeof buildRouteServices>): void {
  registerRecommendationTrace(app, ctx.store, ctx.trace);
  registerOwnerReplies(app, ctx.store);
  registerHttpPolicy(app);
  registerRequestHolds(app, requestHolds);
  registerPageRoutes(app, page, scripts);
  registerReleaseNotesRoutes(app, page);
  registerPageFiles(app, page);
  registerTailscaleRoutes(app, ctx);
  registerAccountsRoutes(app, ctx);
  registerReachRoutes(app, reachRoutes, publicSwitch);
  registerHealthRoutes(app, ctx);
  registerConfigRoutes(app, ctx, sessions);
  registerClassRoutes(app, ctx);
  registerModelChangeRoutes(app, ctx.modelChanges);
  registerUsageRoutes(app, ctx);
  registerMachineRoutes(app, ctx);
  registerEmbedderRoutes(app, ctx);
  registerSkillRoutes(app, ctx);
  registerVoiceRoutes(app, ctx);
  registerBrowserRoutes(app, ctx, ctx.deps.loopbackIsRemote);
  registerImageRoutes(app, ctx);
  registerChannelRoutes(app, ctx, sessions.publicAccess);
  registerMachineSettingsRoutes(app, ctx);
  registerAiSourceRoutes(app, ctx);
  registerMgmtChat(app, mgmtChat);
  registerConversationRoutes(app, ctx);
  registerLifecycleRoutes(app, ctx, sessions.publicAccess);
  registerFileRoutes(app, ctx);
  registerDefinitionRoutes(app, ctx);
  registerAgentSecretRoutes(app, ctx);
  registerConsoleRoutes(app, ctx, shutdown, stopConsoles, sessions);
  registerAppRoutes(app, ctx, sessions.publicAccess);
  registerHomeScreenRoutes(app, ctx);
  registerScheduleRoutes(app, ctx);
  registerMemoryRoutes(app, ctx);
  registerModelRoutes(app, ctx);
  registerConsultRoutes(app, ctx);
  registerProblemReportRoutes(app, ctx);
  registerWebChatRoutes(app, webChat);
  registerOpsAgentRoutes(app, ctx);
  registerGoogleRoutes(app, ctx);
  registerInspectRoutes(app, ctx);
  registerBackupRoutes(app, ctx);
  registerAdoptRoutes(app, ctx);
  registerTransferRoutes(app, ctx);
  registerMemberRoutes(app, ctx, sessions);
  registerJoinPage(app, page, scripts);
}

/** What registerRoutes hands back to index.ts. */
export interface RoutesHandle {
  recoverPublicAccess(when: 'startup' | 'status', inspected?: (pending: boolean) => void, bindings?: { main: number; proxy: number }): Promise<PublicRecovery> | undefined;
  /** Other programs that are public beside Hatchabot now (HB-2109), for the start to say. */
  publicBeside(): Promise<{ count: number; words: string } | undefined>;
  stashOldPendingSecrets(): Promise<void>;
  /**
   * `marked`: the agents the start's reconcile marked running before this,
   * each to have what follows a start once (HB-1756). `restarting`: an agent
   * the start is about to restart (a manager for its tools), whose restart
   * hands it on instead (HB-1756 review 1 #3); `restarted`, whether that
   * restart happened, once the start knows: one not restarted is handed on
   * as it would have been (HB-1756). ownerStartsSettled releases the tools
   * refresh once recovery has checked the interrupted Starts (HB-1790).
   */
  resumeOperations(marked?: readonly string[], restarting?: (agentId: string) => boolean, restarted?: (agentId: string) => Promise<boolean>, ownerStartsSettled?: (handoffs: ReadonlyMap<string, Promise<void>>) => void): Promise<void>;
  /** At boot: tell each owner's management agent of their confirmed changes the restart cut off (HB-1053). Never rejects. */
  tellInterruptedConfirms(cards: InterruptedConfirm[]): Promise<void>;
  startOperationRetryLoop(intervalMs?: number): NodeJS.Timeout;
  /** The pass for a new Google client secret still owed (HB-0463): run every 10 minutes here, and by tests. */
  clientSecretSweep(): Promise<{ pushing: number; waiting: number } | undefined>;
  /**
   * What follows a start, once its gateway answers (the after-start's
   * startHooksFor), for an agent reconcile marked running: its waiting app
   * install among it (HB-1756).
   */
  startHooksFor(agentId: string): void;
  /**
   * The services it built that src/index.ts (the daily storage measurement,
   * `health.diskSweep`) and the tests (a sweep run on demand, a service's
   * state read) reach (HB-1619): they were values stashed on the Fastify
   * instance through casts, set by the route files.
   */
  services: RouteServices;
  /**
   * The management agents' door, built with the handlers it answers with
   * (HB-1654): the boot opens it when a management agent exists; the tests
   * drive it through its handlers.
   */
  opsDoor: OpsListener;
  /** Stop the services registerRoutes built (their timers and waits): called once, at shutdown. */
  stop(): Promise<void>;
}

/** The services on the handle, as the route context carries them, and the hibernation's sweeps and wake. */
export type RouteServices = Pick<RouteContext, 'lifecycle' | 'consoles' | 'apps' | 'backups' | 'schedules' | 'health' | 'usage' | 'accounts' | 'memorySearch' | 'conversations'> & { hibernation: Hibernation };

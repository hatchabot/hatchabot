#!/usr/bin/env node
/**
 * The live tests: what each one proves, what it needs, when it is due, and a
 * record of every run (docs/live-test-runs.md). The unit suite fakes Docker,
 * OpenClaw and the machines; these do not. Release, let the main machine
 * deploy it, run what is due, then promote (promote-hook.sh refuses while
 * anything is due). docs/live-tests.md explains each one.
 *
 *   node scripts/live.mjs list
 *   node scripts/live.mjs due [<tag>]               what is due for that release (default: what the live install runs)
 *   node scripts/live.mjs run <name> [--tag <release>] [--note <text>] [-- <the test's own arguments>]
 *   node scripts/live.mjs gate <tag>                exit 1 when anything that gates is due (promote-hook.sh)
 *
 * A test is due for a release when it has never passed, when a file in its
 * area changed between the release it last passed on and that one, or when a
 * run since that pass, up to that release, failed. One that runs an agent on
 * the install (`agentOnInstall`) is due too while its passes were on an older
 * OpenClaw than the release ships. A test marked `notGating` is still listed
 * as due and run by run-due, but holds no release back.
 */
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, createWriteStream, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { atLeast, versionBehind } from '../src/openclaw/releaseLabel.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const RECORD = join(ROOT, 'docs', 'live-test-runs.md');

/**
 * Every live test. `against`: what the release under test is — the live
 * install (`install`: the version it reports) a release worktree (`checkout`), or a published bundle (`published`).
 * `area`: git pathspecs whose change makes it due again, or `{ path, near }`
 * for a big file most releases touch (routes.ts, cli.ts, store.ts): there a
 * change counts only when a changed line, or the route or command it sits in
 * (the `app.get(…)` / `case '…'` line above it), matches `near` (`touches`).
 * `endsOnRelease`: it installs what is public, not this checkout, so a run counts
 * only when it says it ended on the release under test (`resultOf`, `endedOn`).
 * `fromInstall`: it runs the live install's own copy of its script, from the
 * install's folder (`installFolder`), as the service's unit runs it there:
 * the candidate gate and the restore drill read the `.env` beside them and
 * the docker context written down beside the database it names, and run
 * from this checkout they asked the checkout's Docker and data, not the
 * install's (HB-1759).
 * `agentOnInstall`, on every one: whether it runs an agent on the live install,
 * and so on the OpenClaw that install builds its agents on, which a deploy does
 * not move. Its pass counts only when its row names the OpenClaw the release
 * ships, or a newer one: `hbt upgrade` moves every other install's agents to
 * that one (HB-2121). So does smoke-adopt, whose control plane is its own and
 * whose agent is built on an image of this machine (`ownImage`: its row names
 * that one's OpenClaw, not the install's). Not the clean installs, whose
 * agents are in a VM, on the image the release brings.
 */
const ROUTES = 'src/api/routes.ts';
const CLI = 'src/cli.ts';
const STORE = 'src/store/store.ts';
const LIB = 'scripts/live-lib.mjs';
/**
 * What was src/orchestrator/lifecycle/provision.ts until HB-1620 split it: the
 * build (provisioning/) and the parts features took. A test whose area named
 * provision.ts names all of it, so a change to any part still makes it due.
 */
const PRODUCT_INPUTS = { path: 'scripts/live.mjs', near: /releaseModules|inReleaseWorktree|HB_LIVE_TEST_RELEASE/ };
const PROVISION = ['src/orchestrator/provisioning', 'src/orchestrator/files/agentsMd.ts', 'src/orchestrator/apps/gitDataSources.ts',
  'src/orchestrator/schedules/templateTasks.ts', 'src/orchestrator/members/commandOwners.ts', 'src/orchestrator/memory/checkpoint.ts',
  'src/orchestrator/coordination/renderRefusals.ts', 'src/orchestrator/coordination/foldersAtBuild.ts', 'src/domain/modelRefs.ts', 'src/domain/sharePaths.ts', 'src/domain/slug.ts',
  'src/domain/copyName.ts', 'src/orchestrator/coordination/agentName.ts',
  'src/domain/memoryCap.ts', 'src/orchestrator/settings/fleetKeys.ts',
  { path: 'src/orchestrator/lifecycle/modelRuntime.ts', near: /switchableModelsFor/ }];
/**
 * The clean installs' area: what an install or an upgrade runs, and what
 * changes an install in place. The installer and setup; the upgrade every
 * user runs (`hbt upgrade`, which the test runs), its helpers, the restart
 * onto the new release and what it resolves and checks; the timers that
 * start an upgrade (follow-channel.sh, and follow-latest.sh with
 * deploy-release.sh, which put every release on the main machine before any
 * live test runs); and the uninstall. A change to none of them made any test
 * due (HB-1630); test/liveTests.test.ts fails when a script the install or
 * an upgrade runs is in no test's area.
 */
// Boot phases called by both a fresh install and the isolated adoption server.
const BOOT_PHASES = [
  'src/orchestrator/backups/backups.ts', 'src/orchestrator/google/connectionVault.ts',
  'src/orchestrator/google/connectionsAndAccess.ts', 'src/orchestrator/lifecycle/classChanges.ts',
  'src/orchestrator/lifecycle/agentSettings.ts', 'src/orchestrator/machines/machines.ts', 'src/orchestrator/machines/runtimeImages.ts',
  { path: 'src/api/machine/reachRoutes.ts', near: /createPublicSwitch|const recover =|when === 'startup'/ },
  { path: 'src/orchestrator/backups/restoreDrills.ts', near: /createRestoreDrills|drillSweepEveryMs|sweepTimer/ },
  { path: 'src/orchestrator/google/clientSecretDelivery.ts', near: /createClientSecretDelivery|clientSecretSweep|sweepTimer/ },
  { path: 'src/orchestrator/usage/modelChanges.ts', near: /atStart|backfillModelLedger|pruneModelChanges/ },
  { path: 'src/orchestrator/usage/modelLedger.ts', near: /function backfillModelLedger/ },
  { path: 'src/mgmt/tools.ts', near: /MANIFEST|name:|description:|input_schema|tier:/ },
  { path: 'src/mgmt/restTools.ts', near: /REST_TOOLS|name:|description:|input_schema|tier:/ },
  { path: 'src/ops/opsWeb.ts', near: /OPS_WEB_TOOLS|name: 'ops_|inputSchema:|description:/ },
  { path: 'src/orchestrator/ops/mgmtCards.ts', near: /createMgmtCards|markInterruptedConfirms|tellInterruptedConfirms/ },
  { path: 'src/mgmt/pendingStore.ts', near: /constructor\(opts: PendingStoreOptions/ },
  { path: 'src/orchestrator/ops/hatchabotAgent.ts', near: /createOpsTurns|createHatchabotAgent|driftTimer|createOpsNotifier/ },
  { path: 'src/ops/notify.ts', near: /createOpsNotifier|const chains =|const queued =/ },
  { path: 'src/orchestrator/usage/agentCosts.ts', near: /class TtlCache|constructor\(private readonly ttlMs/ },
];
const ASK = ['src/orchestrator/memory/memoryTurns.ts', 'src/orchestrator/consult/answers.ts',
  { path: 'src/orchestrator/consult/consults.ts', near: /a2aInFlight|AgentTurns|turns\b/ }];
const INSTALL = [
  ...BOOT_PHASES, ...ASK, 'src/openclaw/releaseLabel.mjs', 'src/store/accountStore.ts',
  'src/store/machineOwner.ts', 'src/store/folderMark.ts', 'src/store/instanceLock.ts', 'src/store/rollbackMark.ts',
  'src/store/schemaCopy.ts', 'src/store/schemaVersion.ts', 'src/store/aiSourceStore.ts', 'src/store/tokenHash.ts',
  'src/store/adoptOwnerColumns.ts', 'src/store/adoptionRecovery.ts', 'src/store/publicCleanupStore.ts',
  { path: STORE, near: /constructor\(|first_account|local_accounts|accountStore|pinFirstAccount|adoptLocalOwnerData|localOwnerHas|mayTakeOverInstall|recordAccount|installOwner/ },
  { path: 'src/ops/opsDrift.ts', near: /checkOpsDrift|deps.store.listOpsAgents/ },
  'src/orchestrator/usage/usageSampler.ts', 'src/orchestrator/usage/usageAndBudgets.ts',
  'src/orchestrator/usage/sourceUsage.ts', 'src/orchestrator/usage/fleetUsage.ts', 'src/orchestrator/usage/tokenWatch.ts',
  'src/orchestrator/usage/tokenHealth.ts', 'src/orchestrator/usage/usageAlerts.ts', 'src/orchestrator/coordination/compactionState.ts',
  'src/orchestrator/backups/backupFiles.ts', 'src/orchestrator/backups/backupFolder.ts', 'src/providers/dockerContext.ts', 'src/domain/dockerNames.ts',
  'src/api/trust.ts', 'src/api/publicAccess.ts', 'src/api/proxyListener.ts', 'src/api/machine/pageRoutes.ts',
  'src/api/signIn/identity.ts', 'src/orchestrator/accounts/secondFactors.ts',
  'src/orchestrator/reach/reach.ts', 'src/orchestrator/reach/tailscaleSetup.ts',
  'src/util/appShutdown.ts', 'src/util/serviceLog.ts', 'scripts/service-loader.mjs',
  { path: 'src/orchestrator/console/browser.ts', near: /browserImage|browserRefreshDate/ },
  'deploy/hatchabot.service', 'deploy/hatchabot-backup.service', 'deploy/hatchabot-backup.timer', 'bin/hatchabot.mjs',
  'scripts/env-sync.ts', 'scripts/lost-key.ts', 'src/orchestrator/backups/lostKey.ts', 'src/index.ts', 'src/envCompat.ts', 'src/doctor.ts', 'src/api/appShutdown.ts',
  'src/api/bootFactories.ts', 'src/api/bootListeners.ts', 'src/api/bootManagement.ts', 'src/api/bootSchedules.ts',
  'src/api/checkpoint.mjs', 'src/api/databaseShutdown.ts', 'src/api/httpPolicy.ts', 'src/api/latePorts.ts',
  'src/api/principal.ts', 'src/api/publicStartup.ts', 'src/api/requestOrigin.ts', 'src/api/routeContext.ts',
  'src/api/routedPath.ts', 'src/api/safeguards.ts', 'src/api/requestLog.ts', 'src/api/machine/configRoutes.ts',
  'src/api/signIn/accountsAuth.ts', 'src/api/signIn/accountsRoutes.ts', 'src/api/signIn/auth.ts',
  'src/api/signIn/firstAccount.ts', 'src/api/signIn/sessionCookie.ts', 'src/api/signIn/signInGuards.ts',
  'src/api/usage/aiSourceRoutes.ts', 'src/config/envCatalog.ts', 'src/config/envFile.ts',
  'src/config/firstOwnerSetup.ts', 'src/config/fleetImage.ts', 'src/config/installTls.ts', 'src/config/legacyEnv.ts',
  'src/config/serviceEnvNamed.ts',
  'src/config/liveSettings.ts', 'src/domain/appVersion.ts', 'src/domain/localOwner.ts', 'src/domain/processAlive.ts',
  'src/domain/swap.ts', 'src/ops/autoUpgrade.ts', 'src/ops/opsServer.ts', 'src/ops/peerUser.ts',
  'src/ops/publicIntent.ts', 'src/ops/publicOffMark.ts', 'src/ops/tailnet.ts', 'src/orchestrator/accounts/accounts.ts',
  'src/orchestrator/accounts/cliTokens.ts', 'src/orchestrator/accounts/localAccounts.ts',
  'src/orchestrator/accounts/security.ts', 'src/orchestrator/accounts/signInChanges.ts',
  'src/orchestrator/backups/recoveryReadiness.ts', 'src/orchestrator/lifecycle/bootRecovery.ts',
  'src/orchestrator/lifecycle/operationsResume.ts', 'src/orchestrator/lifecycle/reconcile.ts',
  'src/orchestrator/ops/doormen.ts', 'src/orchestrator/reach/appConfig.ts', 'src/orchestrator/sources/aiSources.ts',
  'src/orchestrator/sources/sourceChanges.ts', 'src/secrets/localSecretStore.ts', 'src/secrets/secretStore.ts',
  'src/util/adoptionBarrier.ts', 'src/util/servingWriteFence.ts', 'src/util/startPhases.ts', 'src/api/errorHandler.ts',
  { path: ROUTES, near: /function (buildSignInServices|registerInstallSignIn|registerRoutes|startRoutes)\b|register(Accounts|Config|Page|Lifecycle|Schedule|Memory|AiSource)Routes|create(Accounts|SignIn|Security)|routeFactoryStartup/ },
  'src/ops/opsTools.ts', 'src/orchestrator/settings/machineDefaults.ts',
  'src/orchestrator/sources/runtimePins.ts', 'src/channels/telegramLeaseRecovery.ts',
  { path: CLI, near: /cmd === '(help|login|doctor|upgrade)'|case '(create|list|delete|start|stop|ask|tasks?)'|function (configDefaults|configPath|readConfigFile|writeConfigValues?|installRequest|serverConfig|doLogin|repoDir|parseArgs|api|agents|resolveAgent|matchAgent|matchTask|pollJson|pickProfile|durationMinutes|invokedAsCli)\b|hbt is the same command/ },
  'scripts/backup-owner.sh', 'scripts/regress-autonomous.sh', 'scripts/build-runtime-image.sh', 'scripts/runtime-pins.mjs',
  'src/orchestrator/coordination/afterRestart.ts',
  'install.sh', 'scripts/setup-host.sh', 'scripts/install-service.sh', 'scripts/systemd-quote.sh', 'scripts/with-docker.sh', 'scripts/build-bundle.sh',
  'scripts/ensure-deps.sh', 'scripts/sqlite-driver.sh', 'scripts/link-cli.sh', 'scripts/cli-launcher.sh', 'scripts/first-run-link.sh', 'scripts/clean-install-test.sh', 'package.json', 'package-lock.json',
  'scripts/upgrade.sh', 'scripts/upgrade-helpers.sh', 'scripts/service-env.sh', 'scripts/restart.sh', 'scripts/upgrade-step.sh', 'scripts/release-target.sh', 'scripts/release-latest.sh', 'scripts/release-manifest.sh',
  'scripts/follow-channel.sh', 'scripts/follow-tries.sh', 'scripts/follow-latest.sh', 'scripts/deploy-release.sh', 'scripts/uninstall.sh'];
export const LIVE_TESTS = [
  {
    // --check-hook: this checkout's pre-push must run the check too; anything
    // it cannot read (the database, GitHub) exits 3, recorded as a fail (#41, 2026-10-09).
    name: 'privacy', cmd: ['node', 'scripts/privacy-check.mjs', '--public', '--check-hook'], against: 'install', agentOnInstall: false, minutes: '1–3', aiTurns: false, everyRelease: true, parallel: true,
    needs: 'this machine\'s install (its private values: agents, people, bots, machines, .env secrets), gh signed in, and this checkout\'s pre-push hook (node scripts/privacy-check.mjs --install-hook)',
    proves: 'nothing GitHub serves — the files and their names, every commit (authors, messages) and tag since the 2026-10-09 scrub, ref names, release notes, issues — names a private value; no tag is from before 1.0 or off main; this checkout\'s pre-push runs the check',
    area: [],
  },
  {
    name: 'capabilities', cmd: ['node', 'scripts/capability-scenario.mjs'], against: 'install', agentOnInstall: true, minutes: '1', aiTurns: false,
    needs: 'a running owned agent with identifiable search settings; --agent <id> selects one',
    proves: 'the health probe checks search installation and the activation evidence available on this release, memory, chat connections and routes, plugins and added commands',
    area: [
      'src/orchestrator/health/health.ts',
      'src/openclaw/capabilityProbe.cjs', 'src/openclaw/capabilityRead.ts', 'src/openclaw/releaseLabel.mjs', 'src/openclaw/searchSelection.cjs', 'src/config/containerEnvironment.cjs',
      'src/api/machine/healthRoutes.ts', 'src/orchestrator/health/capabilities.ts',
      'src/orchestrator/health/healthChecks.ts', 'scripts/capability-scenario.mjs', LIB],
  },
  {
    name: 'runner-scenarios', cmd: ['node', 'scripts/runner-scenarios.mjs'], against: 'install', agentOnInstall: true, minutes: '20–40', aiTurns: false,
    needs: 'a runner (Settings → Hosts); pass -- --runner "<name>", and --old-image <a pre-2026.8 image on it> once it is current',
    proves: 'moves and rebuilds between this machine and a runner across OpenClaw versions; each machine\'s memory search; Install image',
    area: [
      'src/channels/notify.ts', 'src/orchestrator/memory/transcript.ts', 'src/orchestrator/usage/sourceUsage.ts',
      'src/domain/modelCallLines.ts', 'src/domain/loopLines.ts',
      'src/api/agentChecks.ts', 'src/api/operationReplies.ts', 'src/api/requestHolds.ts', 'src/api/data/fileRoutes.ts',
      'src/api/data/fileServices.ts', 'src/domain/imageRepository.ts', 'src/domain/rebuildPolicy.ts', 'src/domain/zoneName.ts',
      'src/orchestrator/coordination/agentWork.ts', 'src/orchestrator/coordination/busy.ts',
      'src/orchestrator/coordination/dockerHold.ts', 'src/orchestrator/coordination/lockOrder.ts',
      'src/orchestrator/coordination/operations.ts', 'src/orchestrator/coordination/quiesce.ts',
      'src/orchestrator/coordination/reservations.ts', 'src/orchestrator/coordination/trace.ts',
      'src/orchestrator/files/agentFiles.ts', 'src/orchestrator/files/agentHome.ts', 'src/orchestrator/files/files.ts',
      'src/orchestrator/health/eventLabels.ts', 'src/orchestrator/lifecycle/agentSettings.ts',
      'src/orchestrator/lifecycle/autoRebuilds.ts', 'src/orchestrator/machines/runtimeImages.ts', 'src/orchestrator/machines/hostProviders.ts',
      'src/orchestrator/machines/machines.ts', 'src/orchestrator/machines/runtimeCaps.ts', 'src/util/queues.ts',
      'src/orchestrator/machines/buildInputs.ts', 'src/orchestrator/machines/imageRecipe.ts',
      'src/orchestrator/machines/imageTagTurns.ts', 'src/orchestrator/machines/tagPublish.ts',
      'src/orchestrator/machines/derivedImage.ts', 'src/orchestrator/files/snapshots.ts',
      'src/orchestrator/google/googleConnections.ts', 'src/orchestrator/google/accessOverview.ts',
      'src/orchestrator/files/coreFiles.ts',
      'src/orchestrator/transfer/moveHost.ts', 'src/orchestrator/transfer/transfer.ts', 'src/orchestrator/machines/runnerSetup.ts', 'src/orchestrator/machines/hosts.ts', 'src/orchestrator/machines/imageInstalls.ts', ...PROVISION, 'src/embedder', 'src/orchestrator/memorySearch/memorySearch.ts', 'src/providers', 'src/domain/dockerNames.ts', 'src/domain/embedding.ts', 'src/domain/runtimeHost.ts', 'src/domain/seedOutput.ts', 'src/openclaw/seedScript.ts', 'src/openclaw/configWriter.ts', 'scripts/runner-scenarios.mjs', LIB,
      { path: ROUTES, near: /buildRebuildServices|registerHealthRoutes|registerLifecycleRoutes/ }, { path: 'src/api/machine/embedderRoutes.ts', near: /'\/v1\/(embedder|embed-)/ }, { path: 'src/api/machine/machineRoutes.ts', near: /'\/v1\/hosts/ }, { path: 'src/api/machine/healthRoutes.ts', near: /'\/v1\/agents\/:id\/events'/ },
      // Move-host's route and its rules moved to the moves, import and export service (HB-0808 step 12).
      'src/orchestrator/transfer/moves.ts', { path: 'src/api/data/transferRoutes.ts', near: /'\/v1\/agents\/:id\/move-host'/ },
      // Rebuild's route moved with the agent lifecycle (HB-0808 step 11).
      { path: 'src/api/agents/lifecycleRoutes.ts', near: /'\/v1\/agents\/:id\/rebuild'/ }, { path: STORE, near: /host|embed/i }],
  },
  {
    name: 'transfer', cmd: ['node', 'scripts/transfer-scenarios.mjs'], against: 'install', agentOnInstall: true, minutes: '15–30', aiTurns: false,
    needs: 'room for 3 agents under the account\'s agent limit; Hatchabot 2.208.0+; the local systemd listener and its pinned Docker daemon with a running agent on a standard volume; 824 MiB for simultaneous copies and framing plus a 1 GiB reserve on each filesystem at the default size; file upload limit above the copy size',
    proves: 'clone, a template shared with its memory and imported, and download → delete → restore: each copy runs web-only and still finds its notes by meaning; after a large download the owner starts the source again and imports identical payload bytes',
    // Clone, export, download, import and restore are the moves, import and export service's (HB-0808 step 12).
    area: [
      { path: 'src/api/ops/problemReportRoutes.ts', near: /reportVersion|reportFacts|\/v1\/diagnostics/ },
      'src/orchestrator/diagnostics/problemReports.ts', { path: 'src/orchestrator/diagnostics/problemReport.ts', near: /boundInput/ },
      { path: 'src/orchestrator/transfer/migrate.ts', near: /receiveMove|moveIdFrom|isMoveSourceId/ },
      'src/domain/envPolicy.ts', 'src/domain/templateParams.ts', 'src/orchestrator/coordination/classDetach.ts',
      'src/orchestrator/transfer/transfers.ts', 'src/domain/personalData.ts', 'src/domain/regexpEscape.ts',
      'src/orchestrator/machines/buildInputs.ts', 'src/orchestrator/machines/derivedImage.ts',
      'src/orchestrator/machines/imageRecipe.ts', 'src/orchestrator/homeScreen/agentIcons.ts',
      'src/orchestrator/files/snapshots.ts', 'src/providers/localDockerProvider.ts',
      { path: 'src/api/agents/lifecycleRoutes.ts', near: /start/ },
      'src/orchestrator/transfer/transfer.ts', 'src/orchestrator/google/carriedAccounts.ts', 'src/orchestrator/transfer/downloadFile.ts', 'src/orchestrator/transfer/template.ts', 'src/orchestrator/transfer/templateLimits.ts', ...PROVISION, 'src/orchestrator/transfer/copies.ts', 'src/domain/sourceRules.ts', 'scripts/transfer-scenarios.mjs', 'scripts/transfer-space.mjs', 'src/providers/portableArchive.cjs', 'src/providers/portableConfig.ts', LIB,
      { path: 'src/api/data/transferRoutes.ts', near: /'\/v1\/agents\/(:id\/)?(clone|export|backup|import|restore)'/ }, { path: CLI, near: /case '(clone|share|export|import|download|backup|restore)'/ }],
  },
  {
    name: 'apps', cmd: ['node', 'scripts/app-scenarios.mjs'], against: 'install', agentOnInstall: true, minutes: '10–15', aiTurns: false,
    needs: 'room for 1 agent under the account\'s agent limit',
    proves: 'an app installs into an agent (its tests run there), its scheduled command runs by itself, updates keep its config, a release with failing tests is refused, rollback and stop work',
    area: [
      'src/orchestrator/apps/appOperations.ts', 'src/orchestrator/apps/appPending.ts', 'src/orchestrator/apps/gitSource.ts',
      'src/orchestrator/files/coreFileTurns.ts', 'src/orchestrator/files/docsSync.ts', 'src/domain/pendingSecretRefs.ts',
      'src/orchestrator/apps/apps.ts', 'src/orchestrator/apps/agentApps.ts', 'scripts/app-scenarios.mjs', LIB,
      { path: 'src/api/data/appRoutes.ts', near: /'\/v1\/(agents\/:id\/app|apps)\b/ }, { path: CLI, near: /case '(app|data)'/ }],
  },
  {
    name: 'console', cmd: ['node', 'scripts/console-scenarios.mjs'], against: 'install', agentOnInstall: true, minutes: '2–5', aiTurns: false,
    needs: 'the local release tag; HATCHABOT_PUBLIC_URL (the HTTPS address other devices use); room for 1 agent',
    proves: 'the app\'s own page at the public address runs whole under its policy, which runs no inline script (signed out, with Google\'s sign-in in identity mode, and signed in; HB-0812); a real browser opens an agent\'s console there: a secure context, its app starts, its live connection to the agent opens and carries messages',
    area: [PRODUCT_INPUTS,
      'src/api/proxyListener.ts', 'src/api/requestOrigin.ts', 'src/api/trust.ts', 'src/api/publicRoutes.ts',
      'src/api/console/consoleHandshake.ts', 'src/api/console/consoleRelay.ts', 'src/api/console/consoleResponseBytes.ts',
      'src/api/console/consoleSessionEvents.ts', 'src/api/console/consoleWorkerStub.ts', 'src/api/console/controlUiAsset.ts',
      'src/api/console/controlUiDocument.ts', 'src/api/console/controlUiHtml.ts', 'src/api/signIn/signinLink.ts',
      'src/domain/consoleIdentityShape.ts', 'src/orchestrator/console/consoles.ts',
      'src/orchestrator/console/controlUiCopies.ts', 'src/orchestrator/console/pairing.ts',
      'src/orchestrator/reach/appAddress.ts', 'src/util/escapeHtml.ts', 'src/util/peerAddress.ts', 'src/util/safeEqual.ts',
      'src/domain/trailingSlashes.ts',
      'src/api/publicAccess.ts', 'src/api/machine/pageRoutes.ts', 'web/sw.js', 'src/api/console/consoleProxy.ts', 'src/api/console/controlUiRebase.ts', 'src/api/console/controlUiMath.ts', 'web/control-ui-math.js', 'web/control-ui-math-source.js', 'web/control-ui-math.css', 'src/api/console/consoleRoutes.ts', 'src/orchestrator/console/consoleGate.ts', 'src/orchestrator/console/consoleSockets.ts', 'src/orchestrator/console/consoleAccess.ts', 'src/orchestrator/voice/voice.ts', 'src/orchestrator/voice/agentVoice.ts', 'src/api/console/voiceRoutes.ts', 'src/openclaw/configWriter.ts', 'scripts/console-scenarios.mjs', 'scripts/signin-link.mjs', LIB,
      { path: ROUTES, near: /\/voice|readVoiceStatus/ }, { path: 'web/index.html', near: /voice|Voice|openGateway|pageSessionEnded|<script|<meta/ }, { path: 'web/app/', near: /voice|Voice|openGateway|pageSessionEnded|HATCHABOT_VERSION|hatchabot-version|accounts\.google/ }],
  },
  {
    name: 'browser', cmd: ['node', 'scripts/browser-scenarios.mjs'], against: 'install', agentOnInstall: true, minutes: '11–16', aiTurns: false,
    needs: 'the local release tag; room for 1 agent; internet from the agents; HATCHABOT_PUBLIC_URL (HTTPS) and --signin-key <file>.key or ~/.config/hatchabot/signin-live-test.key for the sign-in panel and kept-logins checks (otherwise SKIP)',
    proves: 'an agent\'s own browser: off by default, switched on it opens and reads a real page, holds none of the agent\'s files, refuses scripts and private addresses, can be signed in to a site through the sign-in panel (the agent then carries on signed in), keeps that sign-in through a restart with Keep its logins on and loses it after Forget logins, follows an agent restart, and is removed when switched off, its kept logins with it',
    area: [PRODUCT_INPUTS, 'src/api/agents/rebuildServices.ts', 'src/orchestrator/console/browser.ts', 'src/orchestrator/console/agentBrowsers.ts', 'src/orchestrator/console/signInPanels.ts', 'src/orchestrator/console/browserPanel.ts', 'src/orchestrator/console/browserLogins.ts', 'docker/Dockerfile.browser', 'src/providers/browserContainer.ts', 'src/providers/localDockerProvider.ts', 'src/providers/dockerClient.ts', 'src/openclaw/seedScript.ts', 'src/domain/seedOutput.ts', 'src/openclaw/configWriter.ts', 'scripts/browser-scenarios.mjs', 'scripts/browser-live-helpers.mjs', 'scripts/signin-link.mjs', LIB,
      'src/orchestrator/lifecycle/sourceHolds.ts',
      { path: ROUTES, near: /browser/i }, { path: 'src/orchestrator/lifecycle/agentEdits.ts', near: /browser/i }, { path: 'src/api/console/browserRoutes.ts', near: /browser/i }, { path: 'src/orchestrator/lifecycle/rebuildQueue.ts', near: /browser/i }, { path: 'src/orchestrator/provisioning/', near: /browser/i }, { path: CLI, near: /case '(start|stop)'/ }],
  },
  {
    name: 'google-plain-request', cmd: ['node_modules/.bin/tsx', 'scripts/google-scenarios.mjs'], against: 'install', agentOnInstall: true, minutes: '3–5', aiTurns: 'one',
    needs: 'the local release tag and its locked npm dependencies in the offline cache; room for 1 agent; no Google account (a stand-in gog over a made-up mailbox)',
    proves: 'under Code Mode, an agent told of an attached account runs gog for a plain request that names no command, and answers from the result; and the image\'s own gog refuses to send from an account the app gave it with "no send"',
    area: [PRODUCT_INPUTS, 'docker', 'src/openclaw/workspace.ts', 'src/openclaw/skills.ts', 'scripts/google-scenarios.mjs', LIB, { path: 'src/orchestrator/google/googleConnections.ts', near: /importCommand|noSendCommand|credentialsScript|bootstrapScript/ }, { path: 'src/orchestrator/provisioning/', near: /google/i }, { path: 'src/orchestrator/files/agentsMd.ts', near: /google/i }],
  },
  {
    name: 'skills', cmd: ['node_modules/.bin/tsx', 'scripts/skills-scenarios.mjs'], against: 'install', agentOnInstall: true, minutes: '10–18', aiTurns: 'two',
    needs: 'room for 1 web-only agent and a configured AI source; no Google account or external browser service',
    proves: 'selection reaches the runtime, customized instructions survive disable/re-enable and explicit replacement/rollback, a plain Code Mode task invokes its skill fixture, and isolated practice observes skill and sample reads, its tokens in the agent\'s usage exactly once',
    area: [
      'src/domain/modelOptions.ts',
      'src/orchestrator/skills/imageGenerationStatus.ts', 'src/orchestrator/usage/usage.ts',
      'src/orchestrator/usage/usageReadings.ts', 'src/orchestrator/usage/pricing.ts',
      'src/openclaw/skills.ts', 'src/openclaw/workspace.ts', 'src/openclaw/configWriter.ts', 'src/orchestrator/skills/skillsStatus.ts', 'src/orchestrator/skills/skillFiles.ts', 'src/orchestrator/skills/skillTrials.ts', 'src/orchestrator/skills/skills.ts', 'src/api/data/skillRoutes.ts', ...PROVISION, 'scripts/skills-scenarios.mjs', LIB,
      'src/domain/redact.ts', 'src/orchestrator/usage/practiceUsage.ts', 'src/domain/practiceSpent.ts', { path: 'src/api/usage/usageRoutes.ts', near: /'\/v1\/agents\/:id\/usage'|practice/i },
      { path: ROUTES, near: /\/skills|readSkillsStatus/ }, { path: STORE, near: /curatedSkills|curated_skills/i }],
  },
  {
    // Every release: what it proves is what a new OpenClaw, a new image or a
    // change anywhere in the build can take away without a failing test
    // (HB-1597 went unseen for weeks; HB-1600).
    name: 'core-features', cmd: ['node_modules/.bin/tsx', 'scripts/core-scenarios.mjs'], against: 'install', agentOnInstall: true, minutes: '4–8', aiTurns: 'one', everyRelease: true,
    needs: 'the local release tag and its locked npm dependencies in the offline cache; a machine-owner token; room for 1 agent; internet from the agents; one search query (Brave\'s when the fleet has a key)',
    proves: 'a new agent, through its running gateway: its web search is answered by the provider selected by the fleet and its available key, it reads a web page, its memory search tool finds a note by meaning, every plugin Hatchabot relies on is on it, and one model turn reads and writes a file; on OpenClaw 2026.9.7+ resetting it saves a dated excerpt',
    area: [PRODUCT_INPUTS,
      'src/config/claudePlan.ts', 'src/api/machine/machineSettingsRoutes.ts', 'src/orchestrator/settings/fleetSearch.ts',
      'src/orchestrator/settings/machineSettings.ts', 'src/orchestrator/channels/channelTimeout.ts',
      'src/domain/searchAdvice.ts',
      'docker', 'src/openclaw', ...PROVISION, 'src/providers/localDockerProvider.ts', 'src/orchestrator/settings/webSearch.ts',
      'scripts/core-scenarios.mjs', 'scripts/core-live-helpers.mjs', 'scripts/gateway-tool.cjs', LIB],
  },
  {
    // A throwaway bot of its own (never a pool bot, never a real agent's):
    // without its token file the run is a SKIP. A message IN needs a person,
    // so that part runs only with -- --inbound and is said as skipped without.
    // It gates nothing (the owner, 2026-12-17): Telegram is in daily use on
    // the main machine, which a message in from a phone would only repeat.
    notGating: 'Telegram is in daily use on the main machine',
    name: 'telegram', cmd: ['node', 'scripts/telegram-scenarios.mjs'], against: 'install', agentOnInstall: true, minutes: '4–8', aiTurns: 'none (one with --inbound)',
    needs: 'room for 1 agent; a throwaway @BotFather bot\'s token in ~/.config/hatchabot/telegram-live-test.token (otherwise SKIP); for the message in: -- --inbound and the owner at their phone (otherwise that part is a SKIP)',
    proves: 'an agent given a Telegram bot rebuilds with it, its gateway reports the channel connected, its chats are routed to this agent and to no bot that is gone, and its gateway sends a message to the owner; with --inbound, a message from the owner reaches the agent (a pairing request approved) and is answered',
    area: [
      'src/channels/credentialPatterns.ts', 'src/channels/telegramSpare.ts', 'src/domain/botWearer.ts',
      'src/domain/channelIds.ts', 'src/domain/detachOutcome.ts', 'src/orchestrator/channels/bots.ts',
      'src/orchestrator/channels/channels.ts', 'src/orchestrator/channels/chatBots.ts',
      'src/orchestrator/channels/knocks.ts', 'src/orchestrator/channels/spareBots.ts',
      'src/orchestrator/coordination/dmPolicyMemo.ts', 'src/orchestrator/members/claim.ts',
      'src/orchestrator/members/pairingRequests.ts', 'src/orchestrator/members/members.ts', 'src/domain/filesLimit.ts',
      'src/channels/telegramName.ts',
      'src/channels/channel.ts', 'src/channels/composite.ts', 'src/channels/telegramManual.ts', 'src/channels/telegramPool.ts', 'src/openclaw/configWriter.ts',
      'scripts/telegram-scenarios.mjs', 'scripts/telegram-live-helpers.mjs', LIB,
      { path: 'src/api/chat/channelRoutes.ts', near: /'\/v1\/agents\/:id\/(telegram|pairing)/ }, /* the whole file: its Telegram steps are `const … = async` inside one factory, which no anchor line names */ 'src/orchestrator/channels/botChanges.ts',
      { path: 'src/orchestrator/channels/pairingChanges.ts', near: /function approve\b/ }, { path: 'src/orchestrator/provisioning/', near: /telegram/i }, { path: 'src/orchestrator/members/commandOwners.ts', near: /telegram/i }],
  },
  {
    name: 'candidate-gate', cmd: ['bash', 'scripts/candidate-gate.sh'], defaultArgs: ['hatchabot-runtime:latest'], against: 'install', agentOnInstall: true, fromInstall: true, minutes: '5–10', aiTurns: 'two',
    needs: 'a machine-owner token; the image to check (default: this machine\'s default image)',
    proves: 'an agent on that image builds, answers, and keeps its memory search and tools; every plugin Hatchabot relies on is still on it, and a web search through its running gateway is answered by the provider it was built for; and whether one practice turn on its OpenClaw keeps its transcript where Practice reads it and is counted once, so Practice may move to that release (HB-1418; only a warning when not)',
    // The practice turn: the practice script, the usage reader it counts the agent's own calls with, and its check (HB-1418).
    area: [
      'src/orchestrator/sources/runtimePins.ts',
      'docker', 'scripts/build-runtime-image.sh', 'scripts/runtime-pins.mjs', 'scripts/candidate-gate.sh', 'src/openclaw', ...PROVISION,
      'src/orchestrator/skills/skillTrials.ts', 'src/orchestrator/usage/usage.ts', 'scripts/practice-check.ts',
      // What the run spent, as the check reads it (it was in skillTrials.ts, HB-1620).
      'src/domain/practiceSpent.ts',
      // Its last two steps: the relied-on plugins and the search through the running gateway (HB-1601).
      'scripts/core-live-helpers.mjs', LIB, 'src/api/machine/machineSettingsRoutes.ts', 'src/orchestrator/settings/fleetSearch.ts',
      'src/orchestrator/settings/webSearch.ts', 'scripts/gateway-tool.cjs', 'scripts/relied-plugins.ts'],
  },
  {
    name: 'regress-autonomous', cmd: ['bash', 'scripts/regress-autonomous.sh'], against: 'install', agentOnInstall: true, minutes: '10–15', aiTurns: 'about eight',
    needs: 'nothing beyond the live install',
    proves: 'an agent made from the CLI answers, remembers, runs a task on demand and on its schedule, pauses, and keeps both across a restart',
    // The CLI's `tasks` drives the cron routes (scheduleRoutes.ts) and the service's tasks (HB-0808).
    // Its create, list and delete are the agent lifecycle service's records and list (HB-0808 step 11).
    // Its `ask` is the memory service's turn (memoryTurns.ts) behind POST /v1/agents/:id/ask (memoryRoutes.ts, HB-0808 step 13).
    area: [
      ...ASK, 'src/orchestrator/conversation/recent.ts', 'src/orchestrator/lifecycle/selfRestarts.ts',
      'src/orchestrator/lifecycle/hibernation.ts', 'src/orchestrator/lifecycle/hibernate.ts',
      'src/orchestrator/lifecycle/memoryLimits.ts', 'src/orchestrator/settings/searchUsage.ts',
      'src/orchestrator/conversation/conversations.ts', 'src/orchestrator/conversation/lastActivity.ts',
      'src/orchestrator/conversation/unread.ts', 'src/orchestrator/lifecycle/defaultAliases.ts',
      'src/orchestrator/sources/warmModels.ts', 'src/orchestrator/usage/monthlyBudgets.ts',
      'src/api/chat/memoryServices.ts', 'src/domain/budgetRules.ts', 'src/domain/stateMachine.ts',
      'src/orchestrator/lifecycle/afterStart.ts', 'src/orchestrator/lifecycle/agentLifecycle.ts',
      'src/orchestrator/lifecycle/agentView.ts', 'src/orchestrator/lifecycle/capacity.ts', 'src/orchestrator/coordination/agentRoom.ts',
      'src/orchestrator/lifecycle/power.ts', 'src/orchestrator/memory/agentMemory.ts',
      'src/orchestrator/schedules/schedules.ts', 'src/orchestrator/schedules/timezone.ts', 'src/domain/zoneName.ts',
      'src/orchestrator/usage/budgets.ts', 'src/util/backoffWait.ts', 'src/api/ownerReplies.ts',
      'src/domain/hibernateAfter.ts', 'src/orchestrator/schedules/sweeps.ts', 'src/orchestrator/usage/modelReview.ts',
      'src/orchestrator/memory/compaction.ts', 'src/orchestrator/health/posture.ts',
      'src/openclaw', ...PROVISION, 'src/orchestrator/schedules/crons.ts', 'src/orchestrator/transfer/cronImport.ts', 'src/api/data/scheduleRoutes.ts', 'src/domain/newTask.ts', 'src/orchestrator/schedules/tasks.ts', 'src/cli.ts', 'src/util/localTime.ts', 'scripts/regress-autonomous.sh',
      'src/orchestrator/lifecycle/agentRecords.ts', 'src/domain/sourceRules.ts', 'src/orchestrator/lifecycle/agentList.ts', { path: 'src/api/agents/lifecycleRoutes.ts', near: /'\/v1\/agents(\/:id)?'/ },
      { path: 'src/api/chat/memoryRoutes.ts', near: /'\/v1\/agents\/:id\/ask'/ }],
  },
  {
    name: 'restore-drill', cmd: ['bash', 'scripts/restore-drill.sh'], against: 'install', agentOnInstall: false, fromInstall: true, minutes: '10–60', aiTurns: false,
    needs: 'a nightly backup set (newest by default)',
    proves: 'the newest complete backup restores, every agent\'s archive into its own throwaway volume with no network, without touching the live system; its record lands under <backups>/drills',
    area: [
      'src/secrets/localSecretStore.ts', 'src/secrets/secretStore.ts','scripts/backup-volumes.sh', 'scripts/restore-drill.sh', 'scripts/volume-databases.cjs', 'scripts/backup-owner.sh', 'scripts/service-env.sh', 'src/orchestrator/backups/backupFiles.ts', 'src/orchestrator/backups/drills.ts', 'src/orchestrator/transfer/transfer.ts'],
  },
  {
    name: 'upgrade-check', cmd: ['bash', 'scripts/upgrade-check.sh'], against: 'checkout', agentOnInstall: false, minutes: '2–5', aiTurns: false, parallel: true,
    needs: 'nothing (temporary databases)',
    proves: 'databases made by older releases open with this one',
    area: ['src/store', 'scripts/upgrade-check.sh'],
  },
  {
    name: 'smoke-adopt', cmd: ['bash', 'scripts/smoke.sh'], against: 'checkout', agentOnInstall: true, ownImage: true, minutes: '5–10', aiTurns: false,
    needs: 'an agent image on the OpenClaw the release ships: hatchabot-runtime:latest, or the one HATCHABOT_IMAGE names (a throwaway control plane on its own ports); -- --with-telegram also takes over a bot from HATCHABOT_SMOKE_BOT_TOKEN',
    proves: 'switching to Hatchabot: an OpenClaw agent is found and adopted web-only, its workspace and tasks arrive, its console answers, its data folder mounts, a live model change is recorded and its archived workspace can be inspected',
    // The adopt routes and the deferred adopts are the moves, import and export service's (HB-0808 step 12).
    area: [
      ...BOOT_PHASES, 'src/api/agents/inspectRoutes.ts', 'src/orchestrator/diagnostics/inspect.ts',
      'src/orchestrator/lifecycle/archive.ts', 'src/channels/leaveBot.ts', 'src/orchestrator/lifecycle/agentRecords.ts',
      { path: 'src/api/agents/lifecycleRoutes.ts', near: /archive|records\.archive/ },
      'src/api/agents/modelRoutes.ts', 'src/api/usage/modelChangeRoutes.ts', 'src/api/usage/requestLedger.ts',
      'src/orchestrator/usage/modelChanges.ts', 'src/orchestrator/usage/modelLedger.ts', 'src/store/modelLedgerStore.ts',
      'src/orchestrator/lifecycle/modelRuntime.ts', 'src/orchestrator/coordination/judgedImage.ts',
      'src/api/agents/agentSecretRoutes.ts', 'src/orchestrator/agentSecrets/agentSecrets.ts',
      'src/orchestrator/agentSecrets/botTokenStep.ts',
      'src/orchestrator/apps/appsAndSources.ts', 'src/orchestrator/apps/dataSourceLimits.ts',
      'src/orchestrator/apps/dataSources.ts', 'src/orchestrator/apps/folderShare.ts', 'src/orchestrator/transfer/dataPaths.ts',
      'src/orchestrator/transfer/openclawImport.ts',
      'src/orchestrator/transfer/adopt.ts', 'src/orchestrator/transfer/botPollState.ts', 'src/orchestrator/transfer/cronImport.ts', 'src/orchestrator/transfer/adopts.ts', 'src/api/data/adoptRoutes.ts', 'scripts/smoke.sh', 'scripts/smoke-adopt-full.ts', 'scripts/smoke-adopt-scenario.ts', 'scripts/smoke-service.ts', 'scripts/service-loader.mjs', 'src/util/appShutdown.ts'],
  },
  {
    name: 'clean-install', cmd: ['bash', 'scripts/clean-install-test.sh'], against: 'published', agentOnInstall: false, endsOnRelease: true, minutes: '30–60', aiTurns: 'about eight',
    needs: 'LXD on this machine; pass -- --ai-source "<an AI source name>"; stop the VM afterwards',
    proves: 'fresh target setup, installed units, doctor and recovery, plus a stable owner signing in and recovering after upgrade',
    area: INSTALL,
  },
  {
    name: 'clean-install-ubuntu-2204', cmd: ['bash', 'scripts/clean-install-test.sh'], args: ['--image', 'ubuntu:22.04'], against: 'published', agentOnInstall: false, endsOnRelease: true, minutes: '20–40', aiTurns: 'about eight',
    needs: 'as clean-install; the oldest glibc the bundle supports (2.35)',
    proves: 'the clean install on Ubuntu 22.04 (a glibc bug broke stable there once)',
    area: INSTALL,
  },
  {
    name: 'clean-install-debian-12', cmd: ['bash', 'scripts/clean-install-test.sh'], args: ['--image', 'hb-debian-12'], against: 'published', agentOnInstall: false, endsOnRelease: true, minutes: '5–40', aiTurns: 'about eight',
    // LXD's image server has no arm64 Debian 12 VM image; Debian's own cloud
    // image, prepared once into a local LXD image, runs on either CPU (2026-10-09).
    needs: 'as clean-install, plus the local LXD image hb-debian-12 (scripts/make-debian-test-image.sh, once)',
    proves: 'the clean install on Debian 12',
    area: [...INSTALL, 'scripts/make-debian-test-image.sh'],
  },
  {
    name: 'shared-host', cmd: ['bash', 'scripts/shared-host-test.sh'], against: 'checkout', agentOnInstall: false, minutes: '30+', aiTurns: false,
    needs: 'test VMs; only for Hatchabot Cloud', onHold: 'Hatchabot Cloud is on hold',
    proves: 'two tenants on one machine cannot reach each other',
    area: ['scripts/shared-host-test.sh'],
  },
];

// ---- the record ----------------------------------------------------------------
/** Rows of docs/live-test-runs.md: | date | test | pass/fail/skip | release | minutes | note | */
export function readRuns(text) {
  const runs = [];
  for (const line of text.split('\n')) {
    const m = /^\|\s*(\d{4}-\d{2}-\d{2})\s*\|\s*([a-z0-9-]+)\s*\|\s*(pass|fail|skip)\s*\|\s*(v[0-9][^\s|]*)\s*\|\s*(\d+)\s*\|\s*(.*?)\s*\|\s*$/.exec(line);
    if (m) runs.push({ date: m[1], test: m[2], result: m[3], release: m[4], minutes: Number(m[5]), note: m[6] });
  }
  return runs;
}
/** Carry the C1 summary into the row, including a successful search if a later check failed. */
function coreSearchNote(output) {
  const summary = output.split('\nSummary\n').at(-1);
  const skipped = /^  Skipped  C1 [^\n]*?  — (.+)$/m.exec(summary);
  if (skipped) return `C1 skipped: ${skipped[1]}`;
  if (/^  PASS  C1 /m.test(summary)) return 'C1 verified';
  if (/^  FAIL  C1 /m.test(summary)) return 'C1 failed';
  return '';
}

export function coreSearchWarning(tag, runs, cwd = ROOT) {
  const core = runs.filter(r => r.test === 'core-features');
  if (!core.some(r => r.note.startsWith('C1 skipped: '))) return;
  // Compare releases in this tag's history, keeping ledger order for reruns on the same release.
  const releases = gitRead(gitIn(cwd), 'tag', '--merged', tag, '--sort=version:refname').trim().split('\n');
  const history = releases.flatMap(release => core.filter(r => r.release === release));
  const pass = history.findLast(r => r.result === 'pass');
  if (!pass?.note.startsWith('C1 skipped: ')) return;
  // Historical passes predate C1 skips. Search had to pass for those rows to be written.
  const verified = history.findLastIndex(r => r.note.startsWith('C1 verified') || (r.result === 'pass' && !r.note.startsWith('C1 skipped: ')));
  const failed = history.slice(verified + 1).findLast(r => r.note.startsWith('C1 failed'));
  const last = verified >= 0 ? `Search was last verified on ${history[verified].release}` : 'No verified search is recorded';
  return `Warning: core-features passed on ${pass.release} with ${pass.note.split(';')[0]}. ${last}.${failed ? ` C1 failed on ${failed.release} and has not been verified since.` : ''}`;
}
const gitIn = (cwd) => (...args) => spawnSync('git', args, { cwd, encoding: 'utf8' });
const git = gitIn(ROOT);
const tagExists = (t, g = git) => g('rev-parse', '-q', '--verify', `refs/tags/${t}`).status === 0;

function gitRead(git, ...args) {
  const r = git(...args);
  if (r.status !== 0 || r.error) throw new Error(`Cannot check live-test history: git ${args.join(' ')}: ${r.error?.message || r.stderr || 'failed'}`);
  return r.stdout;
}

// On an addition or deletion the path legitimately exists on just one side.
function fileAt(git, rev, file) {
  const r = git('show', `${rev}:${file}`);
  if (r.status === 0 && !r.error) return r.stdout;
  if (!gitRead(git, 'ls-tree', rev, '--', file)) return '';
  throw new Error(`Cannot check live-test history: git show ${rev}:${file}: ${r.error?.message || r.stderr || 'failed'}`);
}

/**
 * package.json and its lock change on every release (the version bump): that
 * alone changes nothing a test proves, or the clean install would be due on
 * every release (2026-10-08). Their other changes (dependencies) still count.
 */
function versionOnly(git, a, b, file) {
  if (!/(^|\/)package(-lock)?\.json$/.test(file)) return false;
  const lines = gitRead(git, 'diff', '-U0', a, b, '--', file).split('\n')
    .filter((l) => /^[+-]/.test(l) && !/^(\+\+\+|---) /.test(l));
  return lines.length > 0 && lines.every((l) => /^[+-]\s*"version":\s*"[^"]*",?\s*$/.test(l));
}

/** The line a route or a CLI command starts on, or a function or method. */
const ANCHOR = /^\s*(?:app\.(?:get|post|put|patch|delete|all)\b|case\s+'[^']*'\s*:)|^  if \(.*\bcmd === '[^']+'|^ {2}[A-Za-z_$][\w$]*\([^)]*\)[^;=]*\{\s*$|^(?:export\s+)?(?:async\s+)?function\b/;

/**
 * Did `file` change between a and b in what `near` names? A changed line
 * that matches, or the route, command or function a change sits in (its
 * anchor line above, the `case` lines falling into it and the two lines
 * after, where a route's path often is). routes.ts changes in nearly every
 * release, so naming it whole made every live test due every time; naming
 * nothing missed its routes (review, 2026-10-09).
 */
export function touches(git, a, b, file, near) {
  const diff = gitRead(git, 'diff', '-U0', a, b, '--', file);
  if (!diff.trim()) return false;
  const show = (rev) => fileAt(git, rev, file).split('\n');
  const before = show(a), after = show(b);
  const around = (lines, n) => {
    let i = Math.min(Math.max(n, 1), lines.length) - 1;
    while (i >= 0 && !ANCHOR.test(lines[i])) i--;
    if (i < 0) return '';
    let s = i;
    while (s > 0 && /^\s*case\s+'[^']*'\s*:/.test(lines[s - 1])) s--;
    return lines.slice(s, i + 3).join('\n');
  };
  for (const line of diff.split('\n')) {
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (h) { if (near.test(around(before, Number(h[1]))) || near.test(around(after, Number(h[2])))) return true; continue; }
    if (/^[+-]/.test(line) && !/^(\+\+\+|---) /.test(line) && near.test(line.slice(1))) return true;
  }
  return false;
}

/** The OpenClaw release `tag` ships: its image's, which `hbt upgrade` moves an install's agents to. */
export function shippedOpenclaw(tag, cwd = ROOT) {
  return /^ARG OPENCLAW_VERSION=(\S+)/m.exec(fileAt(gitIn(cwd), tag, 'docker/Dockerfile.runtime'))?.[1];
}
/** The OpenClaw a row's run was on: the install's, a part of the note by itself, as `run` writes it. */
const ranOn = (row) => row.note.split('; ').map((part) => /^OpenClaw (\S+)$/.exec(part)?.[1]).find(Boolean);
/** Whether a run on OpenClaw `ran` says how agents do on `ships`: the same one or a newer. One not named, or not a release, does not. */
const speaksFor = (ran, ships) => ran === ships || versionBehind(ships, ran);

/**
 * What is due for `tag`, and why (`cwd`: the repository, `arch`: this
 * machine's, both for tests). A test this machine cannot run (`arch`) is
 * still due when it would be; it is marked `manual`, to be run on a machine
 * that can — it was left out without a word before (review, 2026-10-09).
 */
export function dueFor(tag, runs, tests = LIVE_TESTS, cwd = ROOT, arch = process.arch) {
  return dueAndNewer(tag, runs, tests, cwd, arch).due;
}
/** What is `due`; the tests that are not, by a pass on a `newer` OpenClaw than the release ships; and the one it `ships`. */
export function dueAndNewer(tag, runs, tests = LIVE_TESTS, cwd = ROOT, arch = process.arch) {
  const git = gitIn(cwd);
  // A release from before its Dockerfile named one: judged as before.
  const ships = shippedOpenclaw(tag, cwd);
  /** Is release a at or before release b (in history)? */
  const atOrBefore = (a, b) => {
    if (a === b) return true;
    const r = git('merge-base', '--is-ancestor', `refs/tags/${a}`, `refs/tags/${b}`);
    if (!r.error && (r.status === 0 || r.status === 1)) return r.status === 0;
    throw new Error(`Cannot check live-test history: ancestry of ${a} and ${b}: ${r.error?.message || r.stderr}`);
  };
  const out = [], newer = [];
  for (const t of tests) {
    if (t.onHold) continue;
    const manual = t.arch && t.arch !== arch ? { manual: `runs on an ${t.arch} machine, not this one (${arch})` } : {};
    // Its runs on this release and the ones before it (a skip tests nothing).
    const history = runs.filter(r => r.test === t.name && r.result !== 'skip').map(r => {
      // A clean install records what it installed. A mismatch failed the requested release's gate.
      const mismatch = t.endsOnRelease && r.result === 'fail' && /(?:^|; )ended on (v[\d.]+), not (v[\d.]+)$/.exec(r.note);
      return mismatch && mismatch[1] === r.release ? { ...r, release: mismatch[2] } : r;
    });
    const runsUpTo = history.filter(r => atOrBefore(r.release, tag));
    const passes = runsUpTo.filter((r) => r.result === 'pass');
    if (!passes.length) { out.push({ test: t.name, why: 'it has never passed (on this release or an earlier one)', ...manual }); continue; }
    /** The latest of some rows: the release nearest the one being promoted. */
    const latest = (rows) => rows.reduce((a, b) => (atOrBefore(a.release, b.release) ? b : a));
    // A run that failed after a pass, on its release or a later one up to
    // this one: what failed there is not cleared by the earlier pass (audit,
    // 2026-10-20) — nor forgotten by a later release that changed nothing in
    // its area (HB-1069). Rows are in the order they ran.
    const failedSince = (pass) => {
      const at = history.indexOf(pass);
      const since = runsUpTo.filter((r) => r.result === 'fail' && (r.release === pass.release ? history.indexOf(r) > at : atOrBefore(pass.release, r.release)));
      return since.length ? latest(since) : null;
    };
    // A pass on an older OpenClaw than the release ships says nothing of the one its agents go to (HB-2121).
    const held = ships && t.agentOnInstall;
    const counted = held ? passes.filter((r) => speaksFor(ranOn(r), ships)) : passes;
    const lastPass = latest(passes), last = counted.length ? latest(counted) : null;
    // Its last pass does not count for that, and no run has failed since: the reason given, whatever else makes it due.
    const aside = last === lastPass || failedSince(lastPass) ? ''
      : `its pass on ${lastPass.release} ${ranOn(lastPass) ? `ran on OpenClaw ${ranOn(lastPass)}` : 'names no OpenClaw'}, and ${tag} ships ${ships}`;
    const due = (why) => out.push({ test: t.name, why: aside || why, ...manual });
    const latestFail = failedSince(last ?? lastPass);
    const failed = latestFail && (latestFail.release === tag ? `its latest run on ${tag} failed` : `its latest run on ${latestFail.release} failed, and it has not passed since`);
    if (!last) { due(failed); continue; }
    if (held && ranOn(last) !== ships) newer.push({ test: t.name, openclaw: ranOn(last) });
    if (last.release === tag) { if (failed) due(failed); continue; }
    // Not tied to files: what it checks (everything GitHub serves) changes
    // with every release.
    if (t.everyRelease) { due(`it runs on every release (last passed on ${last.release})`); continue; }
    const paths = t.area.filter((x) => typeof x === 'string');
    const changed = paths.length
      ? gitRead(git, 'diff', '--name-only', last.release, tag, '--', ...paths).trim().split('\n').filter(Boolean)
        .filter((f) => !versionOnly(git, last.release, tag, f))
      : [];
    for (const n of t.area.filter((x) => typeof x !== 'string')) {
      // A folder (web/app/, the page's scripts since HB-0811): each of its files that changed.
      const files = n.path.endsWith('/') ? gitRead(git, 'diff', '--name-only', last.release, tag, '--', n.path).trim().split('\n').filter(Boolean) : [n.path];
      for (const file of files) {
        if (changed.includes(file)) continue;
        if (touches(git, last.release, tag, file, n.near)) { changed.push(`${file} (where it uses it)`); break; }
      }
    }
    if (changed.length) due(`${changed.length} file(s) in its area changed since it passed on ${last.release}: ${changed.slice(0, 4).join(', ')}${changed.length > 4 ? ', …' : ''}`);
    else if (failed) due(failed);
  }
  const notGating = new Map(tests.filter((t) => t.notGating).map((t) => [t.name, t.notGating]));
  return {
    due: out.map((d) => (notGating.has(d.test) ? { ...d, notGating: notGating.get(d.test) } : d)),
    newer: newer.filter((n) => !out.some((d) => d.test === n.test)), ships,
  };
}

/** What to say before a test that runs an agent on the install (`live`: what it answers): its pass would not count for `tag`. */
function openclawWarning(tag, live, image) {
  const ships = tagExists(tag) ? shippedOpenclaw(tag) : undefined;
  if (!ships || speaksFor(live.openclaw, ships)) return '';
  if (image) {
    return `⚠ ${tag} ships OpenClaw ${ships}, and ${image}, which this test builds its agent on, ${live.openclaw ? `holds ${live.openclaw}` : 'is not here or does not say which one it holds'}: `
      + `a pass here will not count for ${tag}. Name an image that holds it: HATCHABOT_IMAGE=<image> (docs/live-tests.md, "A release that ships a new OpenClaw").`;
  }
  return `⚠ ${tag} ships OpenClaw ${ships}, and this install ${live.openclaw ? `builds its agents on ${live.openclaw}` : 'does not say which one it builds its agents on'}: `
    + `a pass here will not count for ${tag}. Move the install to ${ships} first (docs/live-tests.md, "A release that ships a new OpenClaw").`;
}

/**
 * What the gate waits on (`due`), what it waits on but this machine cannot
 * run (`manual`), and what is due but gates nothing (`unheld`: run-due still
 * runs it, and `due` says how it went).
 */
export function splitDue(all) {
  const held = all.filter((d) => !d.notGating);
  return { due: held.filter((d) => !d.manual), manual: held.filter((d) => d.manual), unheld: all.filter((d) => d.notGating) };
}

/**
 * The record as committed (HEAD): what the gate reads. Rows a run appended
 * but nobody committed counted before, so a promote could pass on a record
 * that never reached the repository (review, 2026-10-09).
 */
export function committedRuns(cwd = ROOT) {
  return readRuns(fileAt(gitIn(cwd), 'HEAD', 'docs/live-test-runs.md'));
}

const saysSkip = (output) => /(^|\W)SKIP\b/.test(output.replace(/\x1b\[[0-9;]*m/g, ''));

/**
 * The version a clean install ended on, from its last summary line
 * (`── N passed, 0 failed · vX · logs: … ──`). Null when it names none.
 */
function installSummary(output) {
  const lines = [...output.replace(/\x1b\[[0-9;]*m/g, '').matchAll(/^── \d+ passed, \d+ failed · (v\d[^\s·]*|release unknown) ·/gm)];
  return lines.at(-1)?.[1];
}

export function endedOn(output) {
  const v = installSummary(output);
  return v && v !== 'release unknown' ? v : null;
}

/**
 * A run's result from its exit code and the end of its output. A test that had
 * nothing to test exits 0 and says SKIP: not a pass. Colour codes are
 * stripped first ("\x1b[33mSKIP" hid the word, 2026-10-08). With `release`,
 * the test must also have ended on that version: a clean run of other code
 * fails to verify the target release (HB-0378).
 */
export function resultOf(code, output, release) {
  if (code !== 0) return 'fail';
  const skipped = saysSkip(output);
  const summary = release && installSummary(output);
  if (release && summary !== release && (summary || !skipped)) return 'fail';
  return skipped ? 'skip' : 'pass';
}

// ---- the live install --------------------------------------------------------
function loadEnv() {
  const f = join(homedir(), '.config', 'hatchabot', 'env');
  if (!existsSync(f)) return;
  for (const line of readFileSync(f, 'utf8').split('\n')) {
    const m = /^\s*([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
}
async function installVersion() {
  loadEnv();
  const base = (process.env.HATCHABOT_URL || 'http://localhost:8080').replace(/\/$/, '');
  try {
    const r = await fetch(`${base}/v1/diagnostics`, { headers: { authorization: `Bearer ${process.env.HATCHABOT_TOKEN || ''}` }, signal: AbortSignal.timeout(10_000) });
    if (r.ok === false) return {};
    const j = await r.json();
    return { version: j.version, openclaw: j.openclaw };
  } catch { return {}; }
}
/** The image a test with `ownImage` builds its agent on, as scripts/smoke-adopt-scenario.ts takes it, and the OpenClaw that one holds. */
function ownImage() {
  loadEnv();
  const image = process.env.HATCHABOT_IMAGE || 'hatchabot-runtime:latest';
  const r = spawnSync('docker', ['image', 'inspect', '--format', '{{index .Config.Labels "org.agentclaw.openclaw-version"}}', image], { encoding: 'utf8', timeout: 20_000 });
  const v = r.status === 0 ? r.stdout.trim() : '';
  return { image, openclaw: v && v !== '<no value>' ? v : undefined };
}
/**
 * The folder the live install runs from (HB-1759): HATCHABOT_PROD_DIR (this
 * shell's, or ~/.config/hatchabot/env's), as scripts/deploy-release.sh puts
 * each release there, else ~/hatchabot-prod, its default.
 */
export function installFolder(env = process.env, home = homedir()) {
  return resolvePath(env.HATCHABOT_PROD_DIR?.trim() || join(home, 'hatchabot-prod'));
}
/**
 * Why test `t` cannot run from the install's folder `dir` for the release
 * the install answers (`version`), or undefined: its script is not there,
 * or the folder holds another release than the one the install runs (a
 * HATCHABOT_PROD_DIR naming another folder), whose `.env` and data would
 * be another install's.
 */
export function installFolderProblem(t, dir, version) {
  const script = t.cmd.find((a) => a.startsWith('scripts/'));
  if (script && !existsSync(join(dir, script))) {
    return `${dir} has no ${script}, so it is not the folder the live install runs from. Set HATCHABOT_PROD_DIR=<that folder> in ~/.config/hatchabot/env (or this shell), then run it again.`;
  }
  let held;
  try { held = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version; } catch { held = undefined; }
  if (!held || `v${String(held).replace(/^v/, '')}` !== version) {
    return `${dir} holds ${held ? `v${String(held).replace(/^v/, '')}` : 'no release Hatchabot can read'}, but the live install answers ${version}, so it is not the folder the install runs from. Set HATCHABOT_PROD_DIR=<that folder> in ~/.config/hatchabot/env (or this shell), then run it again.`;
  }
  return undefined;
}
/**
 * The harness owns this cutoff, including for releases that lack a comparator:
 * it asks this checkout's OpenClaw boundary, never the release under test's.
 */
export function checkpointEligible(label) {
  // A label the boundary cannot place is unknown, never a silent skip.
  return atLeast(label, [2026, 9, 7], 'stable');
}

export function completedCheckpoint(report) {
  if (/^  PASS  C6 /m.test(report)) return true;
  const skipped = /^  Skipped  C6 [^\n]*  — OpenClaw (\S+) predates the session-memory hook$/m.exec(report);
  return !!skipped && checkpointEligible(skipped[1]) === false;
}

/** Load product inputs from the install's tag, including its dependency versions for TypeScript modules. */
export async function releaseModules(...files) {
  const tag = process.env.HB_LIVE_TEST_RELEASE || (await installVersion()).version;
  if (!/^v\d+\.\d+\.\d+$/.test(tag ?? '') || !tagExists(tag)) throw new Error(`No release tag for the live install (${tag ?? 'unknown'}). Fetch its tag before running this test.`);
  return inReleaseWorktree(tag, dir => Promise.all(files.map(input => {
    if (typeof input === 'string') return import(pathToFileURL(join(dir, input)).href);
    // Select by file presence. A broken export in the newer layout must fail.
    const choice = input.find(([file]) => existsSync(join(dir, file)));
    if (!choice) throw new Error('Missing tagged input in ' + tag);
    const [file, symbol] = choice;
    return import(pathToFileURL(join(dir, file)).href).then(module => {
      if (typeof module[symbol] !== 'function') throw new Error(tag + ' lacks callable ' + symbol + ' in ' + file);
      return module[symbol];
    });
  })), files.some(file => typeof file === 'string' && file.endsWith('.ts')), true);
}
/** Build dependencies from the tag's lockfile, using npm's cache for unchanged packages. */
async function inReleaseWorktree(tag, run, installDeps = true, readOnly = false) {
  // smoke-adopt shares a folder under its cwd; the discovery scan excludes /tmp and hidden folders.
  const temp = mkdtempSync(join(homedir(), 'hb-release-'));
  const cwd = join(temp, 'checkout');
  const worktree = (...args) => {
    const r = git('-c', 'core.hooksPath=/dev/null', 'worktree', ...args);
    if (r.status !== 0) throw new Error(r.stderr || 'git worktree failed');
    return r.stdout;
  };
  let registered = false, interrupted = false, child;
  const stop = () => { interrupted = true; child?.kill('SIGTERM'); };
  if (readOnly) { process.on('SIGTERM', stop); process.on('SIGINT', stop); }
  try {
    worktree('add', '--quiet', '--detach', cwd, `refs/tags/${tag}`);
    registered = true;
    // Both checks run through tsx. Older tags may keep it with their development tools.
    const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
    if (`v${pkg.version}` !== tag) throw new Error(`Release tag ${tag} contains package version ${pkg.version}.`);
    if (installDeps) {
      const depSet = pkg.dependencies?.tsx ? '--omit=dev' : '--include=dev';
      const mode = readOnly ? ['--offline', '--ignore-scripts'] : ['--prefer-offline'];
      const status = await new Promise((resolve, reject) => {
        child = spawn('npm', ['ci', ...mode, depSet, '--no-audit', '--no-fund'], { cwd, stdio: 'inherit' });
        child.once('error', reject);
        child.once('close', resolve);
      });
      child = undefined;
      if (interrupted) throw new Error('Release preparation interrupted');
      if (status !== 0) throw new Error(readOnly ? `Could not prepare ${tag} offline. Check the npm cache for its locked dependencies.` : `Could not install dependencies for ${tag}`);
    }
    const result = await run(cwd);
    if (readOnly) await new Promise(resolve => setImmediate(resolve));
    if (interrupted) throw new Error('Release preparation interrupted');
    return result;
  } finally {
    try {
      // git add can be interrupted after registering a partial checkout.
      if (registered || worktree('list', '--porcelain', '-z').split('\0').includes('worktree ' + cwd)) {
        worktree('remove', '--force', cwd);
      }
      rmSync(temp, { recursive: true, force: true });
    } finally {
      if (readOnly) { process.off('SIGTERM', stop); process.off('SIGINT', stop); }
    }
  }
}

/**
 * The order to run what is due: tests flagged `parallel` touch none of the
 * live install's agents (privacy reads GitHub, upgrade-check uses temporary
 * databases), so they run alongside the rest. Everything else runs one at a
 * time: they make test agents on the live install (its agent limit), share its
 * Docker, and the runner test points the runner's default image at an old one
 * while it runs. The clean installs touch no agent either, but a VM started
 * alongside the others has stopped by itself on every such run (HB-0381).
 */
export function planRun(due, tests = LIVE_TESTS) {
  const byName = new Map(tests.map((t) => [t.name, t]));
  const names = due.filter((d) => !d.manual).map((d) => d.test);
  return { parallel: names.filter((n) => byName.get(n)?.parallel), serial: names.filter((n) => !byName.get(n)?.parallel) };
}

/**
 * run-due's arguments. --args <name>="<its arguments>" passes a test its own
 * (e.g. the runner test's --old-image). --ai-source <name> goes to every clean
 * install whole: a source's name may hold spaces, which --args splits on.
 */
export function runDueArgs(rest) {
  const extra = new Map();
  let aiSource = '';
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--args') { const [n, ...v] = String(rest[++i] ?? '').split('='); extra.set(n, v.join('=').split(/\s+/).filter(Boolean)); }
    else if (rest[i] === '--ai-source') aiSource = String(rest[++i] ?? '');
  }
  const tag = rest.find((a, i) => !a.startsWith('--') && rest[i - 1] !== '--args' && rest[i - 1] !== '--ai-source');
  return { extra, aiSource, tag };
}

// ---- the commands --------------------------------------------------------------
async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const runs = existsSync(RECORD) ? readRuns(readFileSync(RECORD, 'utf8')) : [];
  if (cmd === 'list' || !cmd) {
    for (const t of LIVE_TESTS) {
      const last = runs.filter((r) => r.test === t.name).at(-1);
      const where = t.arch && t.arch !== process.arch ? ` (runs on an ${t.arch} machine, not this one)` : '';
      console.log(`${t.name.padEnd(20)} ${t.onHold ? `(on hold: ${t.onHold})` : last ? `last ${last.result} on ${last.release}, ${last.date}` : 'never recorded'}${where}${t.notGating ? ` (gates nothing: ${t.notGating})` : ''}`);
      console.log(`${''.padEnd(20)} ${t.proves}. ${t.minutes} min; AI turns: ${t.aiTurns || 'none'}. Needs: ${t.needs}.`);
    }
    return;
  }
  if (cmd === 'due' || cmd === 'gate') {
    const tag = rest[0] || (cmd === 'due' ? (await installVersion()).version : undefined);
    if (!tag) { console.error(`usage: live.mjs ${cmd} <tag>`); process.exit(2); }
    if (!tagExists(tag)) { console.error(`No tag ${tag} here (git fetch --tags).`); process.exit(2); }
    // The gate goes by the committed record only; `due` says what is not committed yet.
    const committed = committedRuns();
    const record = cmd === 'gate' ? committed : runs;
    const warning = coreSearchWarning(tag, record);
    if (warning) console.warn(warning);
    const { due: all, newer, ships } = dueAndNewer(tag, record);
    if (newer.length) {
      const on = [...new Set(newer.map((n) => n.openclaw))].map((v) => `${v} (${newer.filter((n) => n.openclaw === v).map((n) => n.test).join(', ')})`);
      console.log(`Passed on OpenClaw ${on.join(', ')}, newer than this release's ${ships}: counted.`);
    }
    if (cmd === 'due' && runs.length > committed.length) console.log(`(${runs.length - committed.length} run(s) in docs/live-test-runs.md are not committed yet — the gate counts only committed ones.)`);
    const { due, manual, unheld } = splitDue(all);
    if (unheld.length) {
      console.log(`Due for ${tag} but gating nothing — run-due runs it; how it goes holds no release back:`);
      for (const d of unheld) console.log(`  ${d.test.padEnd(20)} ${d.notGating}; ${d.why}`);
    }
    if (manual.length) {
      console.log(`Due for ${tag} but not on this machine — run each where it can run, and commit the record:`);
      for (const d of manual) console.log(`  ${d.test.padEnd(20)} ${d.manual}; ${d.why}`);
    }
    if (!due.length) { console.log(`✓ No live test${manual.length ? ' this machine can run' : ''} is due for ${tag}.`); return; }
    console.log(`${due.length} live test(s) due for ${tag}:`);
    for (const d of due) console.log(`  ${d.test.padEnd(20)} ${d.why}`);
    console.log('Run each with: node scripts/live.mjs run <name> [-- its arguments]  (docs/live-tests.md)');
    if (cmd === 'gate') process.exit(1);
    return;
  }
  if (cmd === 'run-due') {
    // Every test due for this release: the parallel ones alongside the one-at-a-time chain.
    const { extra, aiSource, tag: named } = runDueArgs(rest);
    const live = await installVersion();
    const tag = named || live.version;
    if (!tag || !tagExists(tag)) { console.error(`usage: live.mjs run-due [<tag>] [--ai-source <name>] [--args <name>="<args>"]… (no tag ${tag ?? ''} here)`); process.exit(2); }
    const { parallel, serial } = planRun(dueFor(tag, runs));
    if (!parallel.length && !serial.length) { console.log(`✓ No live test is due for ${tag}.`); return; }
    // Said here too: each child's own warning goes to its log.
    const warning = live.version === tag && serial.some((n) => LIVE_TESTS.some((t) => t.name === n && t.agentOnInstall && !t.ownImage)) ? openclawWarning(tag, live) : '';
    if (warning) console.warn(warning);
    const logs = mkdtempSync(join(tmpdir(), 'hb-live-'));
    console.log(`${parallel.length + serial.length} due for ${tag} — alongside: ${parallel.join(', ') || 'none'}; one at a time: ${serial.join(', ') || 'none'}. Logs: ${logs}/<test>.log`);
    const one = (name) => new Promise((resolve) => {
      const out = createWriteStream(join(logs, `${name}.log`));
      const args = [...(extra.get(name) ?? []), ...(aiSource && LIVE_TESTS.find((t) => t.name === name)?.endsOnRelease ? ['--ai-source', aiSource] : [])];
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'run', name, '--tag', tag, ...(args.length ? ['--', ...args] : [])], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
      child.stdout.pipe(out, { end: false }); child.stderr.pipe(out, { end: false });
      const t0 = Date.now();
      console.log(`▶ ${name}`);
      child.on('close', (code) => { out.end(); const m = Math.max(1, Math.round((Date.now() - t0) / 60_000)); console.log(`${code === 0 ? '✓' : '✗'} ${name} (${m} min)`); resolve({ name, code: code ?? 1 }); });
      child.on('error', () => { out.end(); resolve({ name, code: 127 }); });
    });
    const serialRun = (async () => { const r = []; for (const n of serial) r.push(await one(n)); return r; })();
    const results = [...(await Promise.all(parallel.map(one))), ...(await serialRun)];
    const bad = results.filter((r) => r.code !== 0);
    console.log(bad.length ? `✗ ${bad.length} did not pass: ${bad.map((r) => r.name).join(', ')} — see their logs` : `✓ all ${results.length} passed or were recorded (commit docs/live-test-runs.md)`);
    process.exit(bad.length ? 1 : 0);
  }
  if (cmd === 'run') {
    const name = rest[0];
    const t = LIVE_TESTS.find((x) => x.name === name);
    if (!t) { console.error(`No live test "${name}". node scripts/live.mjs list`); process.exit(2); }
    const dash = rest.indexOf('--');
    const own = dash >= 0 ? rest.slice(dash + 1) : (t.defaultArgs ?? []);
    const before = dash >= 0 ? rest.slice(1, dash) : rest.slice(1);
    const ni = before.indexOf('--note');
    const note = ni >= 0 ? String(before[ni + 1] ?? '') : '';
    const tagAt = before.indexOf('--tag');
    const named = tagAt < 0 ? undefined : before[tagAt + 1];
    const built = t.ownImage ? ownImage() : undefined;
    const release = { ...(t.against === 'install' || tagAt < 0 ? await installVersion() : { version: named }), ...(built ? { openclaw: built.openclaw } : {}) };
    if (!release.version) { console.error('Could not determine the target release (HATCHABOT_URL / HATCHABOT_TOKEN or --tag <release>).'); process.exit(2); }
    if (tagAt >= 0 && (!named || named !== release.version)) { console.error(`The live install must be on the requested release ${named}.`); process.exit(2); }
    if (t.against !== 'install' && (!/^v\d+\.\d+\.\d+$/.test(release.version) || !tagExists(release.version))) {
      console.error(`No release tag ${release.version} here (git fetch --tags).`); process.exit(2);
    }
    const target = t.endsOnRelease ? ['--target', release.version] : [];
    if (t.endsOnRelease && own.some(a => ['--image', '--channel', '--target', '--upgrade-to', '--no-upgrade', '--upgrade-account-only', '--installer-url', '--bundle-base', '--keep-running'].includes(a))) {
      throw new Error('The live registry selects the image and install paths. Use --tag before -- to select the release.');
    }
    // The program is the table's; what this command was given is only ever its arguments (no shell reads them).
    const [program, ...fixed] = t.cmd;
    const args = [...fixed, ...(t.args ?? []), ...own, ...target];
    // The install's own copy, from its folder, as its service runs there (HB-1759).
    const cwd = t.fromInstall ? installFolder() : ROOT;
    const wrong = t.fromInstall ? installFolderProblem(t, cwd, release.version) : undefined;
    if (wrong) { console.error(`✗ ${t.name} was not run: ${wrong}`); process.exit(2); }
    // Not for an image named to the gate: its row says which OpenClaw that one holds.
    const warning = t.agentOnInstall && !(t.name === 'candidate-gate' && dash >= 0) ? openclawWarning(release.version, release, built?.image) : '';
    if (warning) console.warn(warning);
    console.log(`▶ ${t.name} on ${release.version}${release.openclaw ? ` (OpenClaw ${release.openclaw})` : ''}: ${[program, ...args].join(' ')}${t.fromInstall ? ` (in ${cwd})` : ''}`);
    const t0 = Date.now();
    let tail = '';
    const run = (cwd) => new Promise((resolve) => {
      const child = spawn(program, args, { cwd, env: { ...process.env, HB_LIVE_TEST_RELEASE: release.version }, stdio: ['inherit', 'pipe', 'pipe'] });
      const keep = (c) => { tail = (tail + c).slice(-20_000); };
      child.stdout.on('data', (c) => { process.stdout.write(c); keep(String(c)); });
      child.stderr.on('data', (c) => { process.stderr.write(c); keep(String(c)); });
      child.on('close', (c) => resolve(c ?? 1));
      child.on('error', () => resolve(127));
    });
    const code = t.against === 'checkout' ? await inReleaseWorktree(release.version, run) : await run(cwd);
    const minutes = Math.max(1, Math.round((Date.now() - t0) / 60_000));
    // A test that had nothing to test (no token, no runner) says SKIP: that is not a pass.
    const verdict = resultOf(code, tail, t.endsOnRelease ? release.version : undefined);
    const reports = [...tail.matchAll(/^Install paths: (.+)$/gm)];
    const paths = t.endsOnRelease && reports[0]?.[1];
    const image = t.args?.[1] ?? 'ubuntu:24.04';
    const expectedPaths = `fresh ${release.version} on ${image}` + (image === 'ubuntu:24.04' ? `, stable to ${release.version} on ${image}` : '');
    let problem;
    if (verdict === 'pass') {
      if (t.endsOnRelease && (reports.length !== 1 || paths !== expectedPaths)) problem = paths ? 'wrong install paths: ' + paths : 'no completed install paths reported';
      // Its own line, not the last: stderr chunks can reach the tail after it.
      if (t.name === 'runner-scenarios' && !/^Runner phases A and B passed$/m.test(tail)) {
        problem = 'no confirmation that runner phases A and B passed';
      }
      // Install image on real Docker (HB-2032): its copy check runs in every run, and says what it checked.
      else if (t.name === 'runner-scenarios' && !/^Install image check: .+$/m.test(tail)) problem = 'no Install image check reported';
      if (t.name === 'transfer' && !/^Large transfer verified \(HATCHABOT\/2, source restart, imported SHA-256\): [a-f0-9]{64}$/m.test(tail)) {
        problem = 'no verified large transfer reported';
      }
      if (t.name === 'core-features' && !completedCheckpoint(tail)) problem = 'no reset checkpoint result';
      if (t.against === 'install') {
        const current = (await installVersion()).version;
        if (current !== release.version) problem = 'serving release changed or unavailable: ' + (current ?? 'unknown');
      }
    }
    const result = problem ? 'fail' : verdict;
    const installed = t.endsOnRelease ? endedOn(tail) : null;
    const ended = t.endsOnRelease && installed !== release.version && result !== 'skip' ? installed ?? 'an unknown version' : null;
    // The gate's agent ran on the image it checked, whatever the install builds its agents on, and it prints which OpenClaw that holds.
    const openclaw = (t.name === 'candidate-gate' && /^  OpenClaw v?(\S+) · engine /m.exec(tail)?.[1]) || release.openclaw;
    const rowNote = [
      ...(t.name === 'runner-scenarios' ? [...tail.matchAll(/^  SKIP  (phase [AB])$/gm)].map(m => m[1] + ' skipped') : []),
      // What Install image was checked on (scripts/runner-scenarios.mjs --install-image: each side's image store, the ids).
      ...(t.name === 'runner-scenarios' ? [...tail.matchAll(/^Install image check: (.+)$/gm)].map(m => m[1]) : []),
      t.name === 'core-features' ? coreSearchNote(tail) : '',
      t.name === 'core-features' ? tail.match(/^  Skipped  C6 [^\n]*?  — (.+)$/m)?.[1] : '',
      problem || paths,
      openclaw ? `OpenClaw ${openclaw}` : '',
      note,
      ended ? `ended on ${ended}, not ${release.version}` : '',
    ].filter(Boolean).join('; ').replace(/\|/g, '/').replace(/\s+/g, ' ').trim();
    const row = `| ${new Date().toISOString().slice(0, 10)} | ${t.name} | ${result} | ${installed ?? release.version} | ${minutes} | ${rowNote} |\n`;
    appendFileSync(RECORD, row);
    console.log(`\n${result === 'pass' ? '✓' : result === 'skip' ? '–' : '✗'} ${t.name}: ${result} (${minutes} min). Recorded in docs/live-test-runs.md — commit it.`);
    if (ended) console.log(`Not a pass: this run ended on ${ended}, and the release under test is ${release.version}. Check that the target bundle is published before rerunning.`);
    process.exit(result === 'fail' ? 1 : 0);
  }
  console.error('usage: live.mjs list | due [<tag>] | run <name> [--tag <release>] [--note <text>] [-- args] | run-due [<tag>] [--ai-source <name>] [--args <name>="<args>"]… | gate <tag>');
  process.exit(2);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch(err => { console.error(err.message); process.exitCode = 2; });
}

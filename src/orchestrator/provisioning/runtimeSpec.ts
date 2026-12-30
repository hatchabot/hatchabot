/**
 * The runtime spec: what an agent's container is built from, rendered from
 * the registry at each build, and what is recorded once a provider has
 * accepted it (recordApplied). (HB-1620: this was in lifecycle/provision.ts.)
 */
import { ChatCredentialError, SecretNotFoundError } from '../../secrets/secretStore.js';
import { envSettings } from '../../config/envCatalog.js';
import { serviceEnvironment } from '../../config/liveSettings.js';
import { hasLineBreak, keptFromClient, reservedEnvProblem } from '../../domain/envPolicy.js';
import { claudePlanAllowed, CLAUDE_PLAN_HOSTED } from '../../config/claudePlan.js';
import { clearOpsDrift } from '../../ops/opsDrift.js';
import { randomBytes } from 'node:crypto';
import { hostname as osHostname } from 'node:os';
import { basename } from 'node:path';
import type { Store } from '../../store/store.js';
import { renderSeedScript } from '../../openclaw/seedScript.js';
import { type ChannelRooms, type OpenClawConfigPatch, type RuntimeSpec, type RuntimeInfo, type ProvisionSpec, ProviderError } from '../../providers/provider.js';
import { DOORMAN_EMBED_PORT } from '../../providers/doorman.js';
import { agentTimeZone } from '../schedules/timezone.js';
import { GOG_HOME } from '../google/googleConnections.js';
import { channelTimeoutEnv } from '../channels/channelTimeout.js';
import { buildWorkspaceSeed } from '../../openclaw/workspace.js';
import { memoryCapFor } from '../../domain/memoryCap.js';
import { agentMemoryLimits } from '../../domain/swap.js';
import { folderMountNameProblem } from '../apps/dataSourceLimits.js';
import { type FoldersAtBuild, judgeFolders, recordFoldersAtBuild } from '../coordination/foldersAtBuild.js';
import type { Agent, AIProfile, Channel, Host } from '../../domain/types.js';
import { ownSearchKeys, readWebSearch, searchProviderFor } from '../settings/webSearch.js';
import { opsToolsFingerprint } from '../../ops/opsTools.js';
import { consoleAllowUsers, consoleIdentityEnabled } from '../console/consoleAccess.js';
import { consoleIdentity, supportsConsoleIdentity } from '../../openclaw/consoleIdentity.js';
import { SEARCH_KEY_REF, MEDIA_KEY_REF } from '../settings/fleetKeys.js';
import { effectiveModel, modelProviderOf } from '../../domain/modelRefs.js';
import { localModelUrl } from '../../domain/sourceRules.js';
import { sharePathProblem, hostPathTargetProblem } from '../../domain/sharePaths.js';
import { commandOwnersFor } from '../members/commandOwners.js';
import { imageToBuildOn } from './buildImage.js';
import type { ProvisionDeps } from './provisionDeps.js';
import { DockerHeldError, volumeHoldLeft, volumeMade } from '../coordination/dockerHold.js';

/**
 * Renders the full RuntimeSpec for an agent from its current registry state.
 * Used by fresh provisioning, retry, and rebuild — secrets are resolved as
 * late as possible and only ever live in the spec handed to the provider.
 */
export async function buildRuntimeSpec(
  deps: ProvisionDeps,
  agentId: string,
  // Move builds the target spec BEFORE flipping the store's hostId (so a crash
  // mid-move can't strand the record on a host that has no data yet) — this
  // overrides which host the spec resolves against, without a store mutation.
  hostOverride?: Host,
  rebuild?: { agent: Agent; profile: AIProfile; info: RuntimeInfo; imageId?: string; gatewayToken?: string },
): Promise<ProvisionSpec> {
  const { store, secrets } = deps;
  const agent = rebuild?.agent ?? store.getAgent(agentId);
  if (!agent) throw new Error(`No such agent: ${agentId}`);
  const profile = rebuild?.profile ?? store.getAIProfile(agent.aiProfileId);
  if (!profile) throw new Error('Its AI source is gone — pick another under the agent\'s settings, then rebuild.');
  // The rule at selection, again at build time: a source another account
  // stopped sharing after this agent chose it must not land its credential
  // in this container at a later rebuild (30th audit). An agent already
  // running on it keeps it until it moves; a build is the moment it moves.
  if (profile.ownerId !== agent.ownerId && !(rebuild ? store.getAIProfile(profile.id)?.shared : profile.shared)) {
    throw new Error('Its AI source is no longer shared with you — pick another under the agent\'s settings, then rebuild.');
  }
  const host = hostOverride ?? store.getHost(agent.hostId)!;
  const channelRow = store.getChannelForAgent(agentId);
  if (!channelRow && !agent.webOnly) throw new Error(`Agent ${agentId} has no channel yet`);

  // A missing credential's error names only its ref, which the playbook's Check looks for.
  const readCredential = (ref: string) => secrets.get(ref).catch((error: unknown) => {
    if (error instanceof SecretNotFoundError) throw error;
    throw new ChatCredentialError('CHAT_READ_FAILED', 'Could not read a stored credential.');
  });
  const botToken = channelRow ? await readCredential(channelRow.secretRef) : undefined;
  // A local model server needs no credential of any kind: no key to inject,
  // no ~/.claude to mount, nothing that can leak. It is the only vendor where
  // "your data never leaves the machine" is literally true.
  const local = profile.vendor === 'local';
  const subscription = !local && profile.kind === 'subscription';
  // A subscription (Claude Max) profile authenticates one of two ways, and only
  // one of them travels. A `claude setup-token` (profile.secretRef present) is
  // injected as CLAUDE_CODE_OAUTH_TOKEN — pure data, so it rides to any host, a
  // runner included. The machine-login flavour instead bind-mounts the CONTROL
  // PLANE'S ~/.claude, which a remote daemon can't see; that one stays local.
  // A hosted Hatchabot takes Claude by API key only. The API refuses new plan
  // sources there; this catches the ones that already exist (made before
  // managed mode was set, or brought in by an import or restore), at the one
  // place every build, rebuild, move and clone passes through.
  if (subscription && !claudePlanAllowed()) throw new Error(`${CLAUDE_PLAN_HOSTED} Pick an API-key source under the agent's settings, then rebuild.`);
  if (subscription && host.kind !== 'local' && !profile.secretRef) {
    // Enforced at the API too; belt and suspenders here because this is the
    // last gate before a credential decision. See docs/ai-profiles.md.
    throw new Error(
      "This Claude Max profile uses this machine's login, which only reaches agents on this " +
        'machine. To run Max on a runner, add a setup-token profile (`claude setup-token`).',
    );
  }
  // Where-am-I orientation: agents get MOVED between machines, and "which
  // host are you on?" asked in Telegram deserves a true answer. The container
  // hostname becomes `<agent>.<host>` (so a plain `hostname` answers), and
  // HATCHABOT_HOST_NAME carries the human-readable host name for scripts.
  // Both refresh on every rebuild/move because provision re-renders the spec.
  const hostLabel = host.kind === 'local' ? osHostname() : host.name;
  const hostSlug = hostLabel.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63) || 'host';
  // Linux caps a hostname at 64 bytes: a long slug plus a long host name made a
  // container that could not start (audit, 2026-10-23). The agent's part wins.
  const containerHostname = `${agent.slug.slice(0, 63)}.${hostSlug}`.slice(0, 63).replace(/[.-]+$/, '') || agent.slug.slice(0, 63);

  const modelKey =
    subscription || local ? undefined : await readCredential(requireRef(profile.secretRef));

  // Voice & media understanding: OpenClaw transcribes inbound voice notes by
  // sending audio to an audio-capable model (Gemini). One server-level key —
  // set in Settings → AI sources, stored like any credential — lights this up
  // for every agent. Injected HERE (not the Environment tab: GEMINI_* is
  // reserved there on purpose) and only when the profile doesn't already
  // provide it (a google-vendor profile's own key wins via spread order).
  const mediaKey = await readCredential(MEDIA_KEY_REF).catch(() => undefined);
  const searchKey = await readCredential(SEARCH_KEY_REF).catch(() => undefined);
  // Subscription with a stored secret = a `claude setup-token` token (macOS
  // hosts, where the login lives in the Keychain and can't be file-mounted).
  // Claude Code reads it from CLAUDE_CODE_OAUTH_TOKEN; no ~/.claude mount.
  const oauthToken =
    subscription && profile.secretRef ? await readCredential(profile.secretRef) : undefined;
  const modelServer = profile.baseUrl && localModelUrl(profile.baseUrl);
  if (local && !modelServer) {
    throw new Error('Local AI profile has no model server URL');
  }

  // Always pairing mode, never a hard allowlist: pairing already enforces
  // §12.4 (only approved senders chat; strangers get a pending request), AND
  // it keeps the door open for invitees who join after a rebuild — a hard
  // allowlist would silently reject their first contact. allowFrom seeds the
  // known members on fresh volumes.
  const allowFrom = store.listAllowedChannelUserIds(agentId);
  // Slack and Discord: written only when the image carries the plugin. A row
  // whose plugin is missing (an agent pinned to an older image) is left out of
  // this build rather than failing it; the Messaging tab says why.
  const slackRow = store.getChannelForAgent(agentId, 'slack');
  const discordRow = store.getChannelForAgent(agentId, 'discord');
  // Nothing read of an image whose machine does not answer: no new channels this build.
  const info = rebuild?.info ?? (await imageToBuildOn(deps.provider, host, agent.image ?? undefined, (d) => deps.log?.('image.pulling', { agentId, ...d }))).info;
  let channelPlugins = info.channels ?? [];
  const bakedPlugins = info.plugins ?? [];
  const { pluginInstall, openclawVersion } = info;
  const engineless = info.embedEngine === 'none';

  // Memory search engine. `shared` is the service on the machine the agent is
  // built on — this one's, or a runner's own (before 2.147 runners had none,
  // and every 2026.9 agent was refused a runner). When it cannot be had (the
  // service down), the agent is built on the baked engine — never left
  // without one — and the reason is on its record.
  // An image with no engine of its own (label embed-engine=none: OpenClaw
  // 2026.8+, or a -lite build) has only the shared service: the agent is
  // built on it whatever its switch says, and the build refuses rather than
  // leave it without memory search.
  const wantShared = agent.embedMode === 'shared' || engineless;
  let embed: OpenClawConfigPatch['embed'];
  let bakedWhy: string | undefined;
  if (wantShared && !deps.embedder) bakedWhy = 'no memory search service is available on this path';
  else if (wantShared) {
    try {
      embed = await deps.embedder!.credentialsFor(agentId, host.id);
    } catch (err) {
      bakedWhy = (err instanceof Error ? err.message : String(err)).slice(0, 200);
    }
  }
  if (engineless && !embed) {
    deps.log?.('embed.engineless_refused', { agentId, why: bakedWhy });
    throw new ProviderError(`image ${agent.image ?? 'default'} has no embedding engine and the shared service is unavailable: ${bakedWhy}`,
      `Its image has no memory search engine of its own, and the shared memory search service cannot be had (${bakedWhy}). Start the service (Settings → Hosts), or pin the agent to an image that carries an engine.`);
  }
  if (engineless && agent.embedMode !== 'shared') {
    // The record says what the agent runs on, not what the switch once said.
    deps.log?.('embed.forced_shared', { agentId, image: agent.image ?? 'default' });
    store.setAgentEmbedMode(agentId, 'shared');
  }
  if (bakedWhy) {
    deps.log?.('embed.baked_instead', { agentId, why: bakedWhy });
    // On the record, where the agent's engine row can show it — the log alone
    // left the row promising a switch that would not happen (27th audit).
    store.setAgentEmbedIndex(agentId, null, `built on its own engine — ${bakedWhy}`);
  }
  embedDecision.set(agentId, { used: embed ? 'shared' : 'baked', before: agent.appliedEmbedMode ?? 'baked', openclawVersion });
  const roomsOf = (c: Channel): ChannelRooms => {
    const r = (c.settings?.rooms ?? {}) as { mode?: string; roomId?: unknown };
    if (r.mode === 'members') return { mode: 'members' };
    return r.mode === 'room' && typeof r.roomId === 'string' && r.roomId ? { mode: 'room', roomId: r.roomId } : { mode: 'off' };
  };
  /** The servers a Discord bot was in at its last check — the rooms of `members` mode. */
  const serversOf = (c: Channel): string[] => {
    const list = (c.settings?.servers ?? []) as Array<{ id?: unknown }>;
    return Array.isArray(list) ? list.map((g) => String(g?.id ?? '')).filter(Boolean) : [];
  };
  // The same door rule as Telegram (below): allowlist once somebody is
  // admitted, pairing only while nobody is or the owner allows knocks. Discord
  // was hardwired to pairing, so anyone sharing a server could always knock
  // (2026-09-25).
  // An open claim window keeps its door open through a rebuild: written as
  // allowlist, the invitee's first message was dropped (night review).
  const windowOpen = (kind: string) => store.pairingWindows(agent.id).some((w) => w.seat.startsWith(`${kind}:`));
  const doorFor = (allowFrom: string[], kind: string): 'pairing' | 'allowlist' => !allowFrom.length || agent.allowKnocks || windowOpen(kind) ? 'pairing' : 'allowlist';
  let slack: OpenClawConfigPatch['slack'];
  if (slackRow && channelPlugins.includes('slack')) {
    const raw = await readCredential(slackRow.secretRef);
    let t;
    try {
      t = JSON.parse(raw);
      if (typeof t?.botToken !== 'string' || typeof t.appToken !== 'string') throw new Error();
    } catch { throw new ChatCredentialError('CHAT_DECODE_FAILED', 'Could not decode the stored Slack credential.'); }
    const allowFrom = store.listAllowedChannelUserIds(agentId, 'slack');
    slack = { botToken: t.botToken, appToken: t.appToken, dmPolicy: doorFor(allowFrom, 'slack'), allowFrom, rooms: roomsOf(slackRow), servers: serversOf(slackRow) };
  }
  let discord: OpenClawConfigPatch['discord'];
  if (discordRow && channelPlugins.includes('discord')) {
    const allowFrom = store.listAllowedChannelUserIds(agentId, 'discord');
    discord = {
      token: await readCredential(discordRow.secretRef), applicationId: discordRow.accountId,
      dmPolicy: doorFor(allowFrom, 'discord'), allowFrom, rooms: roomsOf(discordRow), servers: serversOf(discordRow),
    };
  }
  // Debug door: each agent's Control UI published on a stable host port
  // behind a per-agent gateway token.
  const gateway = store.ensureGatewayAccess(agentId);
  if (rebuild?.gatewayToken) gateway.token = rebuild.gatewayToken;
  // The console with identities (openclaw/consoleIdentity.ts): the owner and
  // the people given web chat reach OpenClaw's own console, each named by
  // Hatchabot's proxy. Not the management agent (its console stays the
  // owner's, behind the token), not an OpenClaw without named roles.
  const consoleSpec: OpenClawConfigPatch['console'] = !agent.ops && consoleIdentityEnabled() && supportsConsoleIdentity(openclawVersion)
    ? {
      trustedProxies: [await deps.provider.hostAddresses?.agentProxySource().catch(() => undefined)].filter((x): x is string => !!x),
      ownerIdentity: consoleIdentity(gateway.token, 'owner', agent.ownerId),
      guestIdentities: consoleAllowUsers(store, agent, gateway.token).slice(1),
    }
    : undefined;
  // Owner-set env vars (e.g. an API key the agent's own tools need). Their
  // values are secrets; fetch them here. The managed AI credentials are spread
  // AFTER these below, so a same-named var can never shadow the agent's own AI
  // auth (the API also refuses those names up front).
  // A value with a line break under a name the agent may not have, one the
  // docker client reads, or one the client has already (HOME, LD_PRELOAD:
  // rows an older release could store) is left out and said (HB-1727): as a
  // bare `-e NAME` it was the client's own setting. Every value now reaches
  // the container through the env file only the container reads, one with a
  // line break encoded (#withEnvFile, envLines.ts, HB-1729).
  const perAgentEnv: Record<string, string> = {};
  const clientEnv = serviceEnvironment();
  const leftOut: string[] = [];
  for (const e of store.listAgentEnv(agentId)) {
    const value = await readCredential(e.secretRef);
    if (hasLineBreak(value) && (keptFromClient(e.name, clientEnv) || reservedEnvProblem(e.name))) { leftOut.push(e.name); continue; }
    perAgentEnv[e.name] = value;
  }
  if (leftOut.length) deps.log?.('runtime.env_left_out', { agentId, names: leftOut.join(', ') });
  // Agent-to-agent: an agent granted peers gets its call token + the address it
  // reaches the control plane on, so its `call-agent` tool can consult them.
  const peerIds = store.listAgentPeers(agentId);
  const callToken = peerIds.length ? await readCredential(`agent-call-token/${agentId}`).catch(() => undefined) : undefined;
  if (callToken) {
    perAgentEnv.HATCHABOT_AGENT_TOKEN = callToken;
    // Where the agent reaches this Hatchabot: the address containers see this
    // machine at, and the port this instance listens on (several instances
    // share a rootless host, each on its own port).
    perAgentEnv.HATCHABOT_INTERNAL_URL = process.env.HATCHABOT_INTERNAL_URL
      ?? `http://${(await deps.provider.hostAddresses?.hostAddressForAgents()) ?? '172.17.0.1'}:${envSettings.appPort.read()}`;
  }
  // The management agent: a fresh propose-only key on every build, and the
  // address of the ops server — its tools and its only way to its AI provider.
  let ops: { mcpUrl: string; token: string; proxyUrl: string; host: string } | undefined;
  if (agent.ops) {
    // Hatchabot's door listens on THIS machine's loopback, and the agent
    // reaches it through its doorman — the one arrangement that works the same
    // on Linux and on Docker Desktop, where the host cannot listen on a Docker
    // address at all (docs/ops-agent-design.md). The door is the process's
    // own, built with its handlers (HB-1654), and opened before the manager's
    // keys are minted: a door that cannot open (NO_OPS_DOOR, a machine that
    // cannot bind) leaves nothing of this build behind. The door reads where
    // to listen from this machine itself, and an open door is reused as it is
    // (HB-1716).
    const at = await deps.opsDoor.open(deps.provider);
    const token = randomBytes(32).toString('base64url');
    // The doorman's own key: what it says first on every connection to the
    // door, so the door knows a doorman from any other container on a host
    // where addresses cannot tell (opsServer.ts). Not on the manager's volume.
    const doormanKey = randomBytes(24).toString('base64url');
    store.setOpsToken(agentId, agent.ownerId, token, doormanKey);
    clearOpsDrift(agentId); // this build re-asserts the lockdown
    // Its tools come from Hatchabot, and OpenClaw reads that list once at
    // start-up: remember which tool list it was built against so an upgrade
    // that changes it can restart it instead of leaving it describing tools it
    // no longer has. Keyed on the list, not the version (review, 2026-09-29).
    store.setAppliedAppVersion(agentId, opsToolsFingerprint());
    // The memory search door, when the manager uses the shared service: its
    // port rides on the doorman, and the agent is pointed at the doorman.
    const embedUrl = embed ? (() => { try { return new URL(embed.baseUrl); } catch { return undefined; } })() : undefined;
    const embedPort = embedUrl ? Number(embedUrl.port) || (embedUrl.protocol === 'https:' ? 443 : 80) : undefined;
    const jails = deps.provider.opsJails;
    const jail = jails
      ? await jails.ensureOpsJail({
        agentId, slug: agent.slug, runtimeRef: agent.runtimeRef,
        opsPort: at.port, consolePort: gateway.port, embedPort, doormanKey,
      })
      : { doorHost: at.host, doorPort: at.port }; // providers without networks (mock)
    if (embed && embedUrl && jails) embed = { ...embed, baseUrl: `http://${jail.doorHost}:${DOORMAN_EMBED_PORT}${embedUrl.pathname === '/' ? '' : embedUrl.pathname}` };
    ops = {
      host: jail.doorHost,
      token,
      mcpUrl: `http://${jail.doorHost}:${jail.doorPort}/mcp`,
      proxyUrl: `http://ops:${token}@${jail.doorHost}:${jail.doorPort}`,
    };
    Object.assign(perAgentEnv, {
      HTTPS_PROXY: ops.proxyUrl, https_proxy: ops.proxyUrl,
      NO_PROXY: `${jail.doorHost},localhost,127.0.0.1`, no_proxy: `${jail.doorHost},localhost,127.0.0.1`,
      NODE_USE_ENV_PROXY: '1',
    });
    // It consults nobody directly (no route to the main port); drop A2A env.
    delete perAgentEnv.HATCHABOT_AGENT_TOKEN;
    delete perAgentEnv.HATCHABOT_INTERNAL_URL;
  }
  // Every shared folder is judged again at every build, not only when it was
  // added: an agent that swapped a folder inside another share for a symlink
  // to ~/.ssh got it mounted at the next rebuild (night review, 2026-09-28).
  // Refused here, before anything is stopped, the agent keeps running.
  for (const p of [
    ...(agent.sharedPaths ?? []),
    ...store.listDataSources(agent.id).filter((d) => d.kind === 'folder' && d.hostPath).map((d) => d.hostPath!),
  ]) {
    const problem = sharePathProblem(p);
    if (problem) throw new ProviderError(`shared folder refused at build: ${problem}`, `A shared folder is no longer safe to mount: ${problem} Remove it from the agent's Data, then rebuild.`);
  }
  // A folder brought in from OpenClaw is mounted at its own path: judged as a
  // place inside the container too, and judged again here like every share
  // (it was left out of the check above, HB-0053).
  for (const d of store.listDataSources(agent.id)) {
    if (d.kind !== 'folder' || !d.hostPath) continue;
    const problem = folderMountNameProblem(d.mountName) || (d.mountAtHostPath ? hostPathTargetProblem(d.hostPath) : undefined);
    if (problem) throw new ProviderError(`shared folder refused at build: ${problem}`, `A shared folder is no longer safe to mount: ${problem} Remove it from the agent's Data, then rebuild.`);
  }
  // One that is gone is left out: Docker would make it, empty and owned by
  // root, and the agent would take that for its files (HB-2118).
  const folders = judgeFolders(store, agent, host.kind === 'local');
  const folderLeftOut = (p: string) => folders[p] === 'gone' || folders[p] === 'runner';
  const gone = Object.keys(folders).filter((p) => folders[p] === 'gone');
  if (gone.length) deps.log?.('data_source.left_out', { agentId, names: gone.map((p) => basename(p)).join(', ') });
  const seedFiles = store.getAgentSeed(agentId);
  const limits = agentMemoryLimits(store, agent);
  const spec: ProvisionSpec = {
    renderSeedScript,
    agentId,
    slug: agent.slug,
    onSetupWarning: (step) => deps.log?.('runtime.setup_warning', { agentId, step }),
    isolated: agent.ops || undefined,
    // Pinned image, when the agent has one — a candidate under test, or a
    // derived image with extra system packages. Absent = provider default.
    image: rebuild?.imageId ?? agent.image,
    // Its own cap, else its class's, else the fleet default (memoryCap.ts),
    // and the swap it may use on top where the host compresses swap (swap.ts).
    memory: limits.memory,
    memorySwap: limits.swap,
    previousRef: agent.runtimeRef,
    ...(rebuild?.gatewayToken && agent.gatewayToken ? { seedRedactions: [agent.gatewayToken] } : {}),
    ports: [{ host: gateway.port, container: 18789 }],
    workspace: {
      files: buildWorkspaceSeed({
        agentName: agent.name,
        slug: agent.slug,
        persona: agent.persona,
        sharedMemory: agent.sharedMemory,
        curatedSkills: agent.ops ? undefined : agent.curatedSkills,
        // A template import stashes its trained SOUL.md/AGENTS.md here; the seed
        // script only writes files that don't yet exist, so this seeds once.
        seedFiles,
      }),
      // …except over what `agents add` scaffolded moments earlier in the same
      // first build: on 2026.9 it writes its own SOUL.md, AGENTS.md and
      // USER.md, and a template's, a clone's and the manager's files never
      // landed (2026-09-30). The generated SOUL.md and AGENTS.md too: a plain
      // new agent's "What is it for?" persona lives in that SOUL.md, and on
      // 2026.9 OpenClaw's generic "Who You Are" file had been winning.
      replaceScaffold: [...new Set(['SOUL.md', 'AGENTS.md', ...Object.keys(seedFiles)])],
      configPatch: {
        agentId: agent.slug,
        displayName: agent.name,
        model: effectiveModel(agent, profile),
        models: profile.models,
        authMode: subscription ? 'oauth-claude-cli' : 'api-key',
        cronTriggers: agent.cronTriggers === true,
        curatedSkills: agent.ops ? undefined : agent.curatedSkills?.slice(),
        browser: agent.browser === true && !agent.ops,
        userTimezone: agentTimeZone(),
        embed,
        openclawVersion,
        bakedPlugins,
        pluginInstall,
        // The same rule as its environment below: the fleet's key (never the manager's), or its own.
        needsBrave: !agent.ops && !!(searchKey || perAgentEnv.BRAVE_API_KEY),
        searchProvider: searchProviderFor({
          hasFleetKey: !!searchKey,
          hasOwnKey: ownSearchKeys(store.listAgentEnv(agent.id)).length > 0,
          state: readWebSearch(store),
        }),
        // Model refs are provider-prefixed; a Google profile configured as
        // `anthropic/gemini-…` provisions healthy and fails on first use.
        provider: modelProviderOf(profile),
        // A local model server is reached on the jail's own gateway address.
        baseUrl: ops && modelServer ? modelServer.replace(/\/\/172\.17\.0\.1(?=[:/])/, `//${ops.host}`) : modelServer,
        ops: ops && { mcpUrl: ops.mcpUrl, token: ops.token },
        setupToken: oauthToken,
        gatewayToken: gateway.token,
        console: consoleSpec,
        commandOwners: commandOwnersFor(store, agent),
        ...(agent.filesMaxMb ? { filesMaxMb: agent.filesMaxMb } : {}),
        // Web-only agents have no bot: configWriter then writes no Telegram
        // channel at all.
        telegram: channelRow && botToken ? {
          accountId: channelRow.accountId,
          botToken,
          // `allowlist` is the resting state: a DM from anyone not on the
          // list is dropped without a word. `pairing` answers a stranger with
          // "access not configured" and a code, so it is used only when it
          // has to be — when nobody is on the list yet (a fresh agent that
          // would otherwise be unreachable), or when the owner deliberately
          // opened the agent to anyone who finds it. A claim window flips it
          // to pairing for its 30 minutes and back again (see claim.ts).
          dmPolicy: !allowFrom.length || agent.allowKnocks || windowOpen('telegram') ? 'pairing' : 'allowlist',
          allowFrom,
          groupAccess: agent.groupAccess,
          richMessages: agent.richMessages !== false,
          proxy: ops?.proxyUrl,
        } : undefined,
        channelPlugins,
        slack,
        discord: discord && { ...discord, ...(ops ? { proxy: ops.proxyUrl } : {}) },
      },
    },
    hostname: containerHostname,
    env: {
      ...(mediaKey ? { GEMINI_API_KEY: mediaKey } : {}),
      // Fleet search key first, per-agent env after — an agent's own
      // BRAVE_API_KEY (its own quota/bill) wins over the household one.
      // Not for the management agent: a Brave key makes OpenClaw download the
      // Brave plugin from npm at startup, which its jail refuses — it then never
      // comes up healthy (seen live, 2026-09-18). It searches through Hatchabot.
      ...(searchKey && !agent.ops ? { BRAVE_API_KEY: searchKey } : {}),
      // How long a chat-app message may take to get going before OpenClaw
      // retries it: 30 minutes, not OpenClaw's 5, so a long /compact is not
      // retried every 5 minutes for a day (channelTimeout.ts, 2026-10-04).
      // Before perAgentEnv: the agent's own Environment value wins.
      // The shell's clock in the agent's zone (an agent's own TZ, below, wins).
      TZ: agentTimeZone(),
      ...channelTimeoutEnv(),
      ...perAgentEnv,
      // Orientation, not configuration: the human name of the machine this
      // agent runs on, refreshed by every rebuild/move.
      HATCHABOT_HOST_NAME: hostLabel,
      // Its memory budget, so a script can size itself (AGENTS.md says the same).
      HATCHABOT_MEMORY_CAP: memoryCapFor(store, agent),
      // Google-connection credentials (gog) live ON THE VOLUME: they refresh
      // in place and ride Move/backup/export with the agent, while Share
      // templates never include them. See docs/connections-design.md.
      GOG_HOME,
      // $HOME is the agent's persistent volume, so put the conventional
      // user-install locations on PATH for EVERY process (a login shell isn't
      // guaranteed — Claude Code spawns plain `bash -c`). This is what makes a
      // tool the agent installs for itself actually runnable next time.
      PATH: '/home/node/.local/bin:/home/node/.npm-global/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      NPM_CONFIG_PREFIX: '/home/node/.npm-global',
      ...(modelKey
        ? envForProfile(profile.vendor, modelKey)
        : oauthToken
          ? { CLAUDE_CODE_OAUTH_TOKEN: oauthToken }
          : {}),
    },
    hostMounts: [
      // A machine-login Max profile is the PROFILE OWNER'S ~/.claude: OAuth
      // refresh token, every Claude Code transcript, and settings.json (whose
      // hooks execute as them). Only mount it for the profile owner's OWN
      // agents — the `profile.ownerId === agent.ownerId` guard (restored for
      // family-member hardening) means a cross-owner selection never mounts it,
      // backstopping the route checks in create/switch/share.
      ...(subscription && !oauthToken && profile.ownerId === agent.ownerId
        ? [{ source: claudeAuthDir(), target: '/home/node/.claude' }]
        : []),
      // Legacy owner-chosen folders, always read-only. An agent runs with
      // permission prompts disabled and is reachable by everyone in it, so write
      // access would make one bad instruction destructive.
      ...(agent.sharedPaths ?? []).filter((p) => !folderLeftOut(p)).map((p) => ({
        source: p,
        target: `/data/${basename(p)}`,
        readonly: true,
      })),
      // Data sources of kind 'folder' — the same bind mount, but access is
      // per-source: 'rw' drops the :ro flag (gated + warned at the API). (Git
      // sources are cloned onto the volume in Slice B, not mounted here.)
      ...store
        .listDataSources(agent.id)
        .filter((d) => d.kind === 'folder' && d.hostPath && !folderLeftOut(d.hostPath))
        .map((d) => ({
          source: d.hostPath!,
          // Adopted agents bind at the original host path so their existing
          // absolute references resolve; everything else uses /data/<name>.
          target: d.mountAtHostPath ? d.hostPath! : `/data/${d.mountName}`,
          readonly: d.access === 'ro',
        })),
    ],
  };
  // An own key equal to the fleet's is the fleet's, as the search watch reads it (webSearch.ts).
  const brave = spec.env.BRAVE_API_KEY;
  const searchKeyFrom = !brave ? 'none' : perAgentEnv.BRAVE_API_KEY === brave && brave !== searchKey ? 'own' : 'fleet';
  renderedFrom.set(spec, { peerIds: callToken && !agent.ops ? peerIds : [], profileId: profile.id, model: effectiveModel(agent, profile), rebuildOnStart: agent.rebuildOnStart, searchKey: searchKeyFrom, folders });
  return spec;
}

/** The source and model each spec was rendered with: what recordApplied stamps (audit #094). And whose Brave key it holds (HB-0578 review). */
const renderedFrom = new WeakMap<RuntimeSpec, { peerIds: string[]; profileId: string; model: string; rebuildOnStart?: string; searchKey: 'own' | 'fleet' | 'none'; folders: FoldersAtBuild }>();

/**
 * Record what the runtime is actually running. Called only after a provider
 * accepted the rendered spec — recording at render time made a failed rebuild
 * claim the new model while the old container kept running the old one.
 * `spec`: the one it accepted. Its source and model are recorded, not the
 * record as it is by then — a source edited during a slow build was stamped
 * as applied to a container seeded with the old one (audit #094).
 */
export function recordApplied(store: Store, agentId: string, spec?: RuntimeSpec, rebuilt = false): void {
  const agent = store.getAgent(agentId);
  const rendered = spec && renderedFrom.get(spec);
  if (rebuilt && rendered) store.recordAppliedPeers(agentId, rendered.peerIds);
  const profile = agent && store.getAIProfile(agent.aiProfileId);
  // A container made from a spec starts its restart and memory counts again, has
  // the manager's lockdown put back and is the rebuild it needed: a later one is
  // new, not what a Clear covered (HB-0409, HB-0473). A need this one did not
  // cure shows once more. A mere start makes no container and drops nothing.
  if (agent && spec) store.dropAttentionAckKeys(agentId, ['restart:', 'memory', 'opsDrift', 'rebuild:', 'folder:']);
  if (agent && rendered) store.setAgentApplied(agentId, rendered.profileId, rendered.model);
  else if (agent && profile) store.setAgentApplied(agentId, profile.id, effectiveModel(agent, profile));
  // Whose searches its Brave calls spend, until the next build (sourceUsage.ts attributeBrave).
  if (agent && rendered) store.recordAppliedSearchKey(agentId, rendered.searchKey);
  if (agent && rendered) recordFoldersAtBuild(store, agentId, rendered.folders);
  const skills = spec?.workspace.configPatch.curatedSkills;
  if (agent && !agent.ops && skills !== undefined) store.setAgentCuratedSkillsApplied(agentId, skills);
  // This container was made from the settings as they are: nothing is owed to
  // its next start. Only with a spec: a model written onto a stopped agent's
  // volume (applyModelNow) makes no container, and the old one still lacks the
  // change, a bot it gave back among them (HB-0411).
  if (spec && agent?.ops) {
    store.clearAgentHold(agentId, 'ops-tools-restart');
    // A previous container's tools/list cannot speak for this one, even if the runtime reuses its name.
    if (store.agentHold(agentId, 'ops-tools-listed') !== undefined) store.setAgentHold(agentId, 'ops-tools-listed', '');
  }
  // A newer change can arrive while the provider is making this spec's container.
  if (rendered?.rebuildOnStart) store.transact(() => {
    if (store.getAgent(agentId)?.rebuildOnStart === rendered.rebuildOnStart) store.setRebuildOnStart(agentId, null);
  }, 'immediate');
  // Rebuilt: a bot handover a restart cut off is behind it (chatBots.ts handoversCutOff, HB-1481).
  if (spec) store.clearAgentHold(agentId, 'bot-handover');
  // Nor does its class's model wait for the image that can run it any more
  // (lifecycle/classChanges.ts), once its runtime runs that model. A
  // container made from a spec rendered before the class wrote it (a rebuild
  // under way then) does not: it still waits for its own rebuild.
  if (agent) {
    const waits = store.agentHold(agentId, 'model-waits-image');
    if (waits !== undefined && store.getAgent(agentId)?.appliedModel === waits) store.clearAgentHold(agentId, 'model-waits-image', waits);
  }
  const d = embedDecision.get(agentId);
  if (d) {
    // The decision is kept in the store, not in memory, for the re-index
    // step that follows the build's health and syncs
    // (reindexMemoryIfSwitched): a restart in those minutes resumes the
    // build (finishInterruptedRebuild), and a decision held in memory was
    // gone by then, so a build that had changed the engine came up with
    // memory search paused (HB-0831). With the stamp of what it runs on, in
    // one transaction: the stamp alone would read as "nothing changed".
    store.transact(() => {
      store.setAgentEmbedApplied(agentId, d.used);
      store.commitEmbedToken(agentId); // the old key retires now that the new container is accepted
      store.setAgentHold(agentId, 'embed-reindex', JSON.stringify(d));
    });
    embedDecision.delete(agentId);   // consumed: a later live model apply must not stamp a stale one
  }
}

/**
 * This installation's settings (bot, members, model) written over a volume
 * whose config came from elsewhere — a backup restored, or a restore finished
 * after a restart: the same second provision Import and Move use.
 */
export async function reapplyCurrentSettings(deps: ProvisionDeps, agentId: string): Promise<void> {
  // Held while this machine's Docker has none of its agents, or its own
  // volume is not there (asked once, HB-1739): refused, no volume made. A
  // restore that put its volume back lets the hold go (HB-1733).
  { const held = await volumeHoldLeft(deps.store, deps.provider, agentId); if (held) throw new DockerHeldError(held.words); }
  // A build that was never accepted: its memory-search decision must not be
  // stamped by a later model change (2026-10-09).
  let spec: ProvisionSpec;
  try { spec = await buildRuntimeSpec(deps, agentId); await deps.provider.provision(spec); }
  catch (err) { forgetEmbedDecision(agentId); throw err; }
  volumeMade(deps.store, agentId);
  recordApplied(deps.store, agentId, spec);
}

/**
 * A build that never got accepted: its decision must not be applied later
 * (27th audit). One that was accepted and failed after has its re-index
 * kept ('embed-reindex'); the next accepted build's decision replaces it.
 */
export function forgetEmbedDecision(agentId: string): void {
  embedDecision.delete(agentId);
}

export type EmbedDecision = { used: 'baked' | 'shared'; before: 'baked' | 'shared'; openclawVersion?: string };

/**
 * What buildRuntimeSpec decided about memory search, until the provider
 * accepts the build: a hand-off inside one build, which ends with the
 * process (a build cut off before it was accepted is run again, and decides
 * again). Once accepted it is kept in the store for the re-index step
 * (`agent_holds`, 'embed-reindex': recordApplied).
 */
const embedDecision = new Map<string, EmbedDecision>();

function requireRef(ref: string | undefined): string {
  if (!ref) throw new Error('AI profile has no stored credential');
  return ref;
}

/**
 * Where the Claude Code OAuth credential lives on the host. The whole
 * directory is mounted (not the single file) because the CLI refreshes tokens
 * by rewriting the file, and a single-file bind mount would detach on rename.
 */
export function claudeAuthDir(): string {
  return `${process.env.HOME ?? '/root'}/.claude`;
}

function envForProfile(vendor: string, key: string): Record<string, string> {
  switch (vendor) {
    case 'anthropic':
      return { ANTHROPIC_API_KEY: key };
    case 'google':
      return { GEMINI_API_KEY: key };
    case 'openai':
      return { OPENAI_API_KEY: key };
    default:
      throw new Error(`Unsupported AI vendor: ${vendor}`);
  }
}

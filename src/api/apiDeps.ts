import type { routeFactoryStartup } from './bootFactories.js';
import type { CompositeTelegramProvisioner } from '../channels/composite.js';
import type { ChannelConnector, ConnectorKind } from '../channels/connector.js';
import type { OpenclawDistTags } from '../openclaw/npmVersion.js';
import type { buildDerivedImage, removeDerivedImage } from '../orchestrator/machines/derivedImage.js';
import type { HostProviders, HostProvidersDeps } from '../orchestrator/machines/hostProviders.js';
import type { RuntimeProvider } from '../providers/provider.js';
import type { SecretStore } from '../secrets/secretStore.js';
import type { Store } from '../store/store.js';
import type { OperationJournal } from '../orchestrator/coordination/operations.js';
import type { AppShutdown } from '../util/appShutdown.js';
import type { PeerFetch } from '../util/peerAddress.js';
import type { serviceRestart } from './bootSchedules.js';
import type { completeWithProfile, runMgmtCompletion } from './ops/mgmtLlm.js';
import type { PublicAccessApi } from './publicAccess.js';
import type { PrincipalFromCookieHeader } from './principal.js';
import type { IdentityVerifier } from './signIn/identity.js';

/** Session checks shared by HTTP routes and raw WebSocket upgrades. */
export interface SessionAccess {
  principalFromCookieHeader?: PrincipalFromCookieHeader;
  publicAccess?: PublicAccessApi;
  /** Sign-in is off: every request is the owner's, so its Host is looked at (requestOrigin.ts strangersHost). */
  nobodySignsIn?: true;
}

/** Inputs supplied to registerRoutes and shared with feature handlers through RouteContext. */
export interface ApiDeps {
  factoryStartup?: ReturnType<typeof routeFactoryStartup>;
  /** Isolated image cache for a route harness. */
  consoleImageCacheRoot?: string;
  /** The first phase of route registration supplies sessions and security. */
  sessions?: SessionAccess;
  security?: import('../orchestrator/accounts/security.js').Security;
  shutdown?: AppShutdown;
  /** A budget pass confirmed an interrupted owner Start after boot's status deadline. */
  markedRunning?: (agentId: string) => void;
  settledWithoutMark?: (agentId: string) => void;
  hostProviders?: HostProviders;
  /** Stands in for the network when search is checked (tests). */
  searchFetch?: typeof fetch;
  /** Stands in for Telegram when a note is pushed to the owner's phone (tests). */
  pushFetch?: typeof fetch;
  store: Store;
  /**
   * Where the long operations' lines go: the boot's journal (index.ts), the
   * one it marked the last process's interrupted with. The routes record
   * their operations over `store` and this, so the rows and the lines are
   * the boot's (HB-1654). A route harness leaves it out: its app's log.
   */
  operationJournal?: OperationJournal;
  secrets: SecretStore;
  /** Keyed by Host.provider — 'mock', 'local-docker', later 'gce'. */
  providers: Map<string, RuntimeProvider>;
  /** `hatchabot doctor --json` lines for a problem report; tests pass their own (the real one spawns the CLI). */
  reportDoctor?: () => Promise<Array<{ level: string; text: string; fix?: string }> | undefined>;
  /** Git for reading app sources on the host (orchestrator/apps/apps.ts); tests inject one. */
  appGit?: import('../orchestrator/apps/apps.js').Git;
  /** A standalone mount can populate its runner cache using its own warning sinks. */
  remoteProviders?: HostProvidersDeps['remoteProviders'];
  channel: CompositeTelegramProvisioner;
  /** Absolute path to the single-page app. */
  webIndexPath?: string;
  /** Absolute path to the invitee join page. */
  webJoinPath?: string;
  /** The version stamped into the page and its ETag; APP_VERSION unless a test sets it. */
  appVersion?: string;
  /**
   * Canonical origin others should use to reach this control plane, e.g.
   * http://my-host.example.ts.net:8080. Invite links are built from it,
   * so a link minted while the owner browses localhost still works from the
   * invitee's phone.
   */
  publicUrl?: string;
  /** The settings file selected at service startup (envFilePath(env) there). */
  envPath?: () => string;
  /** Test seam for the Google OAuth round-trip (token exchange, userinfo, revoke). */
  oauthFetch?: typeof fetch;
  /** Test seam for calls to another Hatchabot server (pinnedPeerFetch by default). */
  peerFetch?: PeerFetch;
  /**
   * Checks an imported file's bot token with Telegram (its username comes
   * back). Set by the app; the harnesses leave it unset and import fixtures
   * with made-up tokens.
   */
  verifyImportedToken?: (token: string) => Promise<string>;
  dbPath?: string;
  mainPort?: () => number;
  /**
   * Who answers a connect at an address this process does not hold (the
   * public-access switch's ownership rule, src/ops/tailnet.ts probeListener
   * unless given). Tests hand in one limited to the ports they opened.
   */
  listenerProbe?: import('../ops/tailnet.js').ListenerProbe;
  restart?: ReturnType<typeof serviceRestart>;
  loopbackIsRemote?: () => boolean;
  /**
   * What the management agents' door reads for its loopback rule
   * (src/ops/opsServer.ts `loopbackDoorman`): index.ts's copy of the
   * environment, which it marks once the daemon says rootless or Docker
   * Desktop. Unset: process.env.
   */
  dockerEnv?: NodeJS.ProcessEnv;
  /** Drives the login screen the unauthenticated page renders. */
  authMode?: 'password' | 'accounts' | 'identity';
  /** Set in identity mode: lets the join flow bind a membership to an account. */
  verifier?: IdentityVerifier;
  /** Override the OpenClaw npm dist-tags lookup (tests). Defaults to the real
   *  registry fetch; the endpoint caches the result. */
  openclawDistTags?: () => Promise<OpenclawDistTags>;
  /** Override the derived-image builder (tests). Defaults to the real
   *  `docker build`; tests inject a stub so no docker runs. */
  buildImage?: typeof buildDerivedImage;
  /** Test seam: what actually takes the image off the daemon. */
  removeImage?: typeof removeDerivedImage;
  /** Override the base-image build (tests). Default spawns scripts/build-runtime-image.sh. */
  buildBase?: (opts: { version?: string; candidate: boolean; logPath: string; packages?: string; engine?: 'none' | 'baked' }) => Promise<{ ok: boolean; error?: string }>;
  /** Override the mgmt-LLM proxy's Anthropic call (tests). */
  mgmtLlmComplete?: typeof completeWithProfile;
  /** Override the mgmt-LLM CLI path (tests — the real one spawns `claude`). */
  mgmtCliComplete?: Parameters<typeof runMgmtCompletion>[0]['cliComplete'];
  /** Tests: allow a management agent on a provider with no network isolation. */
  allowUnjailedOps?: boolean;
  /** Slack and Discord connectors (tests inject fakes that never touch the network). */
  connectors?: Partial<Record<ConnectorKind, ChannelConnector>>;
}

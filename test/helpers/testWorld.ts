import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import { Store } from '../../src/store/store.js';
import { MockProvider } from '../../src/providers/mockProvider.js';
import { registerRoutes, type ApiDeps } from '../../src/api/routes.js';
import type { SecretStore } from '../../src/secrets/secretStore.js';
import { telegramRefuses } from '../support/telegramStandIn.js';
import { slackConnector } from '../../src/channels/slack.js';
import { discordConnector } from '../../src/channels/discord.js';
import { fetchOpenclawDistTags } from '../../src/openclaw/npmVersion.js';
import { MemSecrets } from './memSecrets.js';

/** The world's secret store, in a file of its own so a test of a service alone has it without loading the routes. */
export { MemSecrets, type MemSecretsOptions, type SecretCall } from './memSecrets.js';

// Enough of the channel surface for the routes that touch it (pool CRUD +
// ownership checks + release on delete). Provisioning a fresh bot is the
// background path we don't assert on; the transfer flows carry their own
// bot token. The pool is a real little in-memory pool so the stock/recycle
// routes are testable; `entries` is exposed for assertions.
function channelStub(secrets: SecretStore, availableBots = 0) {
  const entries: Array<{ username: string; token: string; leasedTo?: string; ownerId?: string | null; leftBy?: string }> = [];
  const pool = {
    entries,
    // Mirrors the real pool's ownership scoping: own + shared (null owner).
    availableCount: (owner?: string, ownOnly = false) =>
      (owner !== undefined && ownOnly ? 0 : availableBots) +
      entries.filter((e) => !e.leasedTo && (owner === undefined || e.ownerId === owner || (!ownOnly && !e.ownerId))).length,
    owns: (u: string) => entries.some((e) => e.username === u),
    list: () =>
      entries.map((e) => ({
        username: e.username,
        secretRef: `telegram/bot/${e.username}`,
        leasedTo: e.leasedTo,
        ownerId: e.ownerId ?? undefined,
      })),
    addToPool: async (u: string, t: string, ownerId?: string | null) => {
      await secrets.put(`telegram/bot/${u}`, t);
      const ex = entries.find((e) => e.username === u);
      if (ex) { ex.token = t; ex.ownerId = ownerId ?? null; }
      else entries.push({ username: u, token: t, ownerId: ownerId ?? null });
    },
    // A lease left to a downloaded copy (leaveBot.ts leaveBotToCopy, HB-1781): noted on the entry, while it is that agent's.
    markLeftToCopy: (u: string, agentId: string) => {
      const e = entries.find((x) => x.username === u && x.leasedTo === agentId);
      if (e) e.leftBy = agentId;
      return !!e;
    },
    removeFromPool: async (u: string, o: { leasedTo?: string } = {}) => {
      const e = entries.find((x) => x.username === u);
      if (!e) throw new Error(`@${u} is not in the pool.`);
      if (e.leasedTo && e.leasedTo !== o.leasedTo) throw new Error(`@${u} is leased to an agent — delete that agent first.`);
      entries.splice(entries.indexOf(e), 1);
      await secrets.delete(`telegram/bot/${e.username}`);
    },
  };
  return { kind: 'telegram', pool, release: async () => {}, discardPending: () => {} };
}

export async function offline(): Promise<never> {
  throw new Error('test world is offline');
}

/**
 * Handed to register() for one dependency, it leaves that one at the app's own default: what an install
 * runs, as src/index.ts hands none. For a test of that default. The test answers for keeping it on this
 * machine: its own listeners (a peer on 127.0.0.1), or the global fetch stubbed (vi.stubGlobal). Every
 * other dependency keeps the world's.
 */
export const APP_DEFAULT: unique symbol = Symbol('the app’s own default');

/**
 * The dependencies APP_DEFAULT is offered for, each with why its default can stay on this machine. Every
 * other default runs a tool of this machine (git on its HOME, Docker, the doctor, the claude CLI on its
 * login) or reaches the network (the management model, Telegram, a search, Slack, Discord): not offered.
 */
export const APP_DEFAULT_KEYS = {
  buildBase: 'the real builder requires a sandbox HOME and a PATH containing only the recording bash shim',
  peerFetch: 'pinnedPeerFetch dials only the address a peer row names: a peer that is the test\'s own listener on 127.0.0.1 keeps it here',
  openclawDistTags: 'fetchOpenclawDistTags() asks npm through the global fetch, read at each call: a test that stubs the global fetch keeps it here',
} as const;
type AppDefaultKey = keyof typeof APP_DEFAULT_KEYS;

type WorldDeps = Omit<ApiDeps, 'store' | 'providers' | 'secrets'>;

/**
 * What register() takes: any of the app's dependencies but the world's store, machines and secret store
 * (give those to testWorld()); APP_DEFAULT_KEYS' also APP_DEFAULT. A key given as undefined keeps the world's own.
 */
export type RegisterDeps = { [K in keyof WorldDeps]?: WorldDeps[K] | (K extends AppDefaultKey ? typeof APP_DEFAULT : never) } & { secrets?: never };

interface TestMachine<Secrets extends SecretStore> {
  secrets: Secrets;
  provider: MockProvider;
  providers: Map<string, MockProvider>;
  channel: ReturnType<typeof channelStub>;
}

/**
 * Seed the store and configure the machine, then call register() to start the routes over those fixtures.
 * Every tool of the machine's (git, image builds, the doctor, the management model) refuses (offline), and
 * so does every way the routes reach past it, unless a test hands register() its own or APP_DEFAULT.
 * `outside`: those ways out (a search, a peer, Telegram and Google, a push, Slack, Discord, the npm
 * registry) go through this one function instead, for a test that notes what is asked.
 */
export function testWorld<Secrets extends SecretStore = MemSecrets>(options: {
  localOwner?: string;
  app?: FastifyInstance;
  availableBots?: number;
  provider?: MockProvider;
  outside?: typeof fetch;
} & ({ db?: Database.Database; store?: never } | { db?: never; store: Store })
  & ({ machine?: undefined; secrets?: Secrets } | { machine: TestMachine<Secrets>; secrets?: never }) = {}) {
  const db = options.store?.rawDb() ?? options.db ?? new Database(':memory:');
  const store = options.store ?? new Store(db);
  const provider = options.machine?.provider ?? options.provider ?? new MockProvider();
  const providers = options.machine?.providers ?? new Map([['mock', provider]]);
  const secrets = options.machine?.secrets ?? options.secrets ?? new MemSecrets();
  const channel = options.machine?.channel ?? channelStub(secrets, options.availableBots);
  const f = options.app ?? Fastify();
  if (options.localOwner !== undefined) {
    store.insertHost({ id: 'h1', ownerId: options.localOwner, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  }
  const outside = options.outside;
  const register = async (deps: RegisterDeps = {}, app = f) => {
    // The world's own: offline, or through `outside`.
    const chosen: Record<string, unknown> = {
      channel,
      openclawDistTags: outside ? () => fetchOpenclawDistTags(outside) : offline,
      appGit: offline, buildBase: offline, buildImage: offline, removeImage: offline,
      reportDoctor: offline, mgmtLlmComplete: offline, mgmtCliComplete: offline,
      searchFetch: outside ?? offline, peerFetch: outside ?? offline, oauthFetch: outside ?? offline,
      pushFetch: outside ?? telegramRefuses,
    };
    for (const [key, value] of Object.entries(deps)) {
      if (value === APP_DEFAULT) {
        // A cast past the type: the default would run a tool of this machine's, or reach out.
        if (!Object.hasOwn(APP_DEFAULT_KEYS, key)) throw new Error(`APP_DEFAULT is not offered for ${key}: see APP_DEFAULT_KEYS`);
        delete chosen[key];
      } else if (value !== undefined) chosen[key] = value;
    }
    const given = deps.connectors ?? {};
    chosen.connectors = {
      slack: given.slack ?? slackConnector(outside ?? offline),
      discord: given.discord ?? discordConnector(outside ?? offline),
    };
    return registerRoutes(app, { ...(chosen as unknown as WorldDeps), store, providers, secrets });
  };
  return { db, store, provider, providers, secrets, channel, f, register };
}

import { servicePass, type AppShutdown } from '../../util/appShutdown.js';
import type { Agent } from '../../domain/types.js';
import type { RuntimeProvider } from '../../providers/provider.js';
import type { SecretStore } from '../../secrets/secretStore.js';
import type { Store } from '../../store/store.js';
import { currentSearchKey, SEARCH_KEY_REF } from './fleetKeys.js';
import { OPS_AGENT_SEARCHES, OWN_BRAVE, ownSearchKey, readSearchPrice, saveSearchPrice, SEARCH_CHECKS, searchUsageReport, type SearchPrice, type SearchUsageReport } from './searchUsage.js';
import { AGENT_SEARCH_TEST_ARGV, createSearchWatch, DEFAULT_CHECK_MS, gatewaySearchShell, readAgentSearchTest, readGatewaySearchTest, type AgentSearchTest, type SearchWatch, type WebSearchState } from './webSearch.js';
import { isThisMachine } from '../coordination/dockerHold.js';

/**
 * Which search the fleet uses, and whether it works (HB-0808 step 15): the
 * one search watch (webSearch.ts, `createSearchWatch`), built here once per
 * process, its ten-minute tick, what the Settings page reads of it, the
 * month's searches (searchUsage.ts), and a real search inside one agent.
 * Nothing here knows about HTTP: who may ask is the route's.
 */
export interface FleetSearch {
  /** The one search watch: the manager's own search (mgmtChat's opsWeb) reads and nudges it too. */
  watch: SearchWatch;
  activeBraveKey(): Promise<string | undefined>;
  /** What the page shows: the watch's state, whether agents are moving, whether a key is set. */
  view(): Promise<SearchView>;
  /** Probe now (one at a time, however often it is pressed: a check spends one Brave query), then the view. */
  check(): Promise<SearchView>;
  /** The month's searches: Brave's against what the key allows, per day, per agent, and the cost (HB-0532). */
  usage(): Promise<SearchUsageReport>;
  /** Save what a Brave search costs and which search the fleet uses; the view after a mode, else the usage. */
  set(change: { mode?: WebSearchState['mode']; price?: SearchPrice }): Promise<SearchView | SearchUsageReport>;
  /** A real search in the agent, through its own settings and keys (the route has checked it may run one). */
  agentTest(agent: Agent & { runtimeRef: string }): Promise<AgentSearchTest>;
  /** A key changed, so what the fleet should use may have: checked again, in the background. */
  keyChanged(): void;
  /** A search the Hatchabot agent made through its own door (mgmtChat's opsWeb), counted in the month's searches as its own (HB-1619: the routes counted it). */
  hatchabotAgentSearched(provider: string): void;
  /** End the tick's timer. */
  stop(): void;
}

export type SearchView = WebSearchState & { moving: boolean; keySet: boolean };

export interface FleetSearchDeps {
  shutdown?: AppShutdown;
  store: Store;
  secrets: Pick<SecretStore, 'get'>;
  providerFor: (hostId: string) => RuntimeProvider;
  isBusy: (agentId: string) => boolean;
  trace: (agentId?: string) => (event: string, detail: Record<string, unknown>) => void;
  /** Tell the machine's owner (the watch says when the fleet moved by itself, or nothing works). */
  notify: (headline: string, detail: string) => void;
  /** The watch's own lines. */
  info: (event: string, detail: Record<string, unknown>) => void;
  warn: (detail: Record<string, unknown>, msg: string) => void;
  /** The tests' stand-in for Brave and DuckDuckGo (no waits between tries then). */
  searchFetch?: typeof fetch;
  /** How often the watch asks Brave again (HATCHABOT_SEARCH_CHECK_MS), when set. */
  checkEveryMs?: number;
  /** The tick's interval; 0 for none (under VITEST, as before). */
  tickEveryMs: number;
  /** Whether a key change checks again at once: not in the tests, which would ask the real Brave. Read at each change. */
  recheckOn: () => boolean;
  /** The clock an agent's test reads the watch's last check against (the tests' fixed one). */
  now?: () => number;
}

export function createFleetSearch(deps: FleetSearchDeps): FleetSearch {
  const { store, secrets, providerFor, trace } = deps;
  const searchWatch = createSearchWatch({
    store,
    braveKey: () => currentSearchKey(secrets),
    providerFor,
    isBusy: deps.isBusy,
    notify: deps.notify,
    log: deps.info,
    spentQuery: () => store.addSearch(SEARCH_CHECKS, 'brave', new Date().toISOString()),
    ...(deps.searchFetch ? { fetchImpl: deps.searchFetch, sleep: async () => {} } : {}),
    ...(deps.checkEveryMs !== undefined ? { checkEveryMs: deps.checkEveryMs } : {}),
    ...(deps.now ? { now: deps.now } : {}),
  });
  /** A key changed, so what the fleet should use may have. Not in the tests: it asks the real Brave. */
  function recheckSearchSoon(): void {
    if (deps.recheckOn()) void searchWatch.recheck().catch((err) => deps.warn({ err: String(err) }, 'search check failed'));
  }
  const tick = deps.tickEveryMs > 0
    ? setInterval(servicePass(deps.shutdown, () => searchWatch.tick().catch((err) => deps.warn({ err: String(err) }, 'search check failed'))), deps.tickEveryMs)
    : undefined;
  tick?.unref();
  const searchView = async (): Promise<SearchView> => ({
    ...searchWatch.state(),
    moving: searchWatch.moving(),
    keySet: await secrets.get(SEARCH_KEY_REF).then(() => true, () => false),
  });
  const searchUsageView = async () => searchUsageReport({
    hours: (from, to) => store.searchHours(from, to),
    state: searchWatch.state(),
    keySet: await secrets.get(SEARCH_KEY_REF).then(() => true, () => false),
    price: readSearchPrice(store),
    nameOf: (id) => store.getAgent(id)?.name,
    now: Date.now(),
  });

  /**
   * Hatchabot's own last check of DuckDuckGo, in the words Settings shows, when
   * it found this machine turned away and speaks for the agent: it was made
   * from this machine, so only of an agent on this machine (a runner can have
   * another connection), and only when it is known when it was made and that
   * was within one check's interval (HB-0506). Otherwise nothing is said.
   */
  function ownCheckFor(agent: Agent): string | undefined {
    const fleet = searchWatch.state();
    if (fleet.duckduckgo?.status !== 'turned-away') return undefined;
    const host = store.getHost(agent.hostId);
    if (!host || host.kind !== 'local' || !isThisMachine(host)) return undefined;
    const at = fleet.checkedAt ? Date.parse(fleet.checkedAt) : NaN;
    const age = (deps.now ?? Date.now)() - at;
    if (!Number.isFinite(age) || age < 0 || age > (deps.checkEveryMs ?? DEFAULT_CHECK_MS)) return undefined;
    return `Hatchabot's own check of DuckDuckGo from this machine, at ${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC, found: ${fleet.duckduckgo.detail}`;
  }
  return {
    watch: searchWatch,
    activeBraveKey: async () => searchWatch.state().active === 'brave' ? secrets.get(SEARCH_KEY_REF).catch(() => undefined) : undefined,
    view: searchView,
    hatchabotAgentSearched: (provider) => { store.addSearch(OPS_AGENT_SEARCHES, provider, new Date().toISOString()); },
    async check() {
      await searchWatch.check();
      return searchView();
    },
    usage: searchUsageView,
    async set(change) {
      if (change.price) saveSearchPrice(store, change.price);
      if (change.mode) await searchWatch.setMode(change.mode);
      return change.mode ? searchView() : searchUsageView();
    },
    async agentTest(agent) {
      const provider = providerFor(agent.hostId);
      // The key its container was built with: Brave is what its searches should use, unless the fleet has moved off Brave.
      const built = store.appliedSearchKey(agent.id);
      const expectsBrave = built === 'own' || (built === 'fleet' && searchWatch.state().active === 'brave');
      const ownsBrave = async () => built ? built === 'own'
        : (await ownSearchKey(store, secrets, agent.id)) ?? store.listAgentEnv(agent.id).some((e) => e.name === 'BRAVE_API_KEY');
      // Its running gateway first, as a conversation's search goes (HB-1598): a new process loads plugins the
      // gateway may not have, and said "works" for an agent that could not search. An OpenClaw that cannot be
      // asked that way is asked by a new process, as before.
      let res = await provider.execShell(agent.runtimeRef, gatewaySearchShell(agent.slug), { timeoutMs: 120_000 })
        .catch((): { code: number; stdout: string; stderr: string } => ({ code: 1, stdout: '', stderr: '' }));
      let out = readGatewaySearchTest(res, expectsBrave);
      if (!out) {
        res = await provider.exec(agent.runtimeRef, AGENT_SEARCH_TEST_ARGV, { timeoutMs: 120_000 });
        out = { ...readAgentSearchTest(res.stdout, res.stderr), via: 'cli' };
      }
      // DuckDuckGo failed, and OpenClaw did not say why (its running gateway keeps the provider's reason
      // from what the tool answers: 2026.9.8, WebSearchProviderError.toResult, "Search failed"), or refused
      // it by status: Hatchabot's own last check of DuckDuckGo is said beside what the agent said, when it
      // found the machine turned away and speaks for this agent (HB-0506).
      if (!out.ok && (out.why === 'unknown' || out.why === 'refused') && out.provider === 'duckduckgo') {
        const seen = ownCheckFor(agent);
        if (seen) out = { ...out, detail: `${out.detail} ${seen}` };
      }
      // A test is a real search: counted with Hatchabot's checks, under the provider that answered (HB-0532).
      // One answered from OpenClaw's cache made no request.
      if (out.ok && !out.cached) {
        const answered = out.provider.toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 32) || 'unknown';
        // Brave on the agent's own key is its own bill, as its other searches
        // are (sourceUsage.ts, attributeBrave): the key its container was built
        // with, else its saved key. It was counted as the fleet key's (HB-0999).
        const own = answered === 'brave' && await ownsBrave();
        store.addSearch(SEARCH_CHECKS, own ? OWN_BRAVE : answered, new Date().toISOString());
      }
      // On its timeline either way it went wrong: a refusal, or a search that works on a provider other than the Brave it has a key for.
      const wrongProvider = out.ok && expectsBrave && out.via === 'gateway' && out.provider !== 'brave' && out.provider !== 'unknown';
      if (!out.ok) {
        trace(agent.id)('search.test_failed', { why: out.why, via: out.via, ...(out.provider ? { provider: out.provider } : {}), stderr: out.via === 'gateway' ? '' : (res.stderr || res.stdout).slice(-300) });
        // A refusal on another provider or the agent's own key says nothing
        // about the fleet key. Checking it would spend a fleet query (HB-1394).
        if ((out.why === 'quota' || out.why === 'key') && out.provider === 'brave'
          && built !== 'none' && !await ownsBrave()) searchWatch.nudge();
      } else if (wrongProvider) trace(agent.id)('search.test_failed', { why: 'not-brave', via: out.via, provider: out.provider });
      return out;
    },
    keyChanged: recheckSearchSoon,
    stop() { if (tick) clearInterval(tick); },
  };
}

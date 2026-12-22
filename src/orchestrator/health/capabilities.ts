import type { Agent, AgentHealth } from '../../domain/types.js';
import { selectedCuratedSkills } from '../../openclaw/skills.js';
import { CHANNEL_ACCOUNT } from '../../openclaw/configWriter.js';
import { readCapabilities, type CapabilitySettings } from '../../openclaw/capabilityRead.js';
import { maxAddedTools } from '../../openclaw/capabilityProbe.cjs';
import type { RuntimeProvider } from '../../providers/provider.js';
import type { Store } from '../../store/store.js';
import { keyedLock } from '../../util/queues.js';
import type { SecretStore } from '../../secrets/secretStore.js';
import { currentSearchKey } from '../settings/fleetKeys.js';
import { ownSearchKeys, readWebSearch, searchKeyHash } from '../settings/webSearch.js';

const capabilityTurns = keyedLock();
const chatNames = { telegram: 'Telegram', slack: 'Slack', discord: 'Discord' };
const pluginNames: Record<string, string> = {
  ...chatNames, 'active-memory': 'Automatic memory recall', 'memory-core': 'Memory search',
  'llama-cpp': 'The built-in memory engine', browser: 'The browser',
};

type SettingsStore = Pick<Store, 'listChannelsForAgent' | 'listAgentPeers' | 'listAgentConnections' | 'getOwnerPref' | 'listAgentEnv'>;
type CapabilityStore = SettingsStore & Pick<Store, 'getAgent' | 'agentHold' | 'setAgentHold' | 'clearAgentHold' | 'transact' | 'recordEvent' | 'dropAttentionAckKeys'>;

interface CapabilityResult {
  health?: AgentHealth;
  capabilityAlerts?: string[];
  checks?: Record<string, boolean | null>;
  search?: CapabilitySettings['search'] | null;
  searchActivationUnreported?: boolean;
}

export function savedCapabilityAlerts(raw: string | undefined): Record<string, string> {
  if (raw) {
    try {
      const entries: unknown = JSON.parse(raw);
      if (entries && typeof entries === 'object' && !Array.isArray(entries) &&
        Object.values(entries).every(v => typeof v === 'string')) return entries as Record<string, string>;
    } catch { /* An unreadable prior report gives no confirmed alerts. */ }
  }
  return {};
}

export function capabilitySettings(store: SettingsStore, agent: Agent, fleetKey: string | null | undefined): CapabilitySettings {
  const channels = store.listChannelsForAgent(agent.id).map(({ kind, accountId }) => ({
    kind, identity: accountId, accountId: kind === 'telegram' ? accountId : CHANNEL_ACCOUNT,
  }));
  const tools = [];
  if (store.listAgentPeers(agent.id).length) tools.push('call-agent');
  if (store.listAgentConnections(agent.id).length || (!agent.ops && selectedCuratedSkills(agent.curatedSkills).includes('gog'))) tools.push('gog');
  const local = agent.embedMode !== 'shared';
  const settings: CapabilitySettings = { slug: agent.slug, channels, memory: local ? 'local' : 'openai-compatible', tools,
    plugins: ['active-memory', 'memory-core', ...(local ? ['llama-cpp'] : []), ...(agent.browser && !agent.ops ? ['browser'] : []), ...channels.map(c => c.kind)] };
  if (!agent.ops) {
    const fleet = readWebSearch(store);
    const own = ownSearchKeys(store.listAgentEnv(agent.id));
    // The seed installs Brave for either key, independently of live provider selection.
    settings.needsBrave = !!fleetKey || own.includes('BRAVE_API_KEY');
    settings.searchPolicy = { own, fleetOn: fleet.active === 'brave', fleetKey: fleetKey ?? undefined,
      awaitingFleetKey: fleetKey === undefined };
  }
  return settings;
}

/** Only the agent's own settings supply the words in an alert or an event. */
export function capabilityLabels(settings: CapabilitySettings): Record<string, string> {
  const labels: Record<string, string> = {};
  if (settings.search) {
    const provider = settings.search === 'brave' ? 'Brave' : 'DuckDuckGo';
    labels.search = provider + " search isn't loaded";
    labels.searchInstalled = provider + " search isn't installed";
  }
  labels.memory = settings.memory === 'local' ? "Memory search isn't using the built-in engine" : "Memory search isn't using the shared service";
  for (const id of settings.plugins) labels['plugin.' + id] = pluginNames[id] + " isn't loaded";
  for (const { kind } of settings.channels) {
    labels['connected.' + kind] = chatNames[kind] + " isn't connected";
    labels['route.' + kind] = chatNames[kind] + " isn't routed to this agent";
  }
  for (const tool of settings.tools) labels['tool.' + tool] = `The ${tool} command isn't available`;
  return labels;
}

export function checkCapabilities(store: CapabilityStore, secrets: Pick<SecretStore, 'get'>, provider: RuntimeProvider, agent: Agent, mode: 'sweep' | 'doctor' | 'preview' = 'sweep') {
  return capabilityTurns.run(agent.id, () => checkCapabilitiesInTurn(store, secrets, provider, agent, mode), 40_000);
}

/** The caller holds this agent's turn from its first gateway read through saving the findings. */
async function checkCapabilitiesInTurn(store: CapabilityStore, secrets: Pick<SecretStore, 'get'>, provider: RuntimeProvider, agent: Agent, mode: 'sweep' | 'doctor' | 'preview'): Promise<CapabilityResult | undefined> {
  if (!agent.runtimeRef || agent.state !== 'RUNNING' || agent.hibernatedAt || agent.migratedTo) return;
  const ref = agent.runtimeRef;
  const currentRuntime = () => {
    const a = store.getAgent(agent.id);
    return a?.state === 'RUNNING' && a.runtimeRef === ref && a.hostId === agent.hostId && !a.hibernatedAt && !a.migratedTo ? a : undefined;
  };
  const start = currentRuntime();
  if (!start) return;
  // null is a confirmed keyless fleet. An unreadable secret leaves automatic selection unknown.
  const fingerprint = () => currentSearchKey(secrets).then(key => key ? searchKeyHash(key) : null, () => undefined);
  const fleetKey = !start.ops ? await fingerprint() : undefined;
  const settings = capabilitySettings(store, start, fleetKey);
  // If the fleet key cannot be read, fresh installation evidence can still clear a saved finding.
  const recheckBrave = settings.searchPolicy?.awaitingFleetKey &&
    !!savedCapabilityAlerts(store.agentHold(agent.id, 'capability-alerts')).braveInstalled;
  const pieces = await readCapabilities(provider, ref, recheckBrave ? { ...settings, needsBrave: true } : settings, mode === 'doctor');
  const latestKey = settings.searchPolicy ? await fingerprint() : undefined;
  const health = mode === 'doctor' ? pieces.health as AgentHealth | undefined : undefined;
  try {
    return store.transact(() => {
      const now = currentRuntime();
      if (!now) return;
      if (now.updatedAt !== start.updatedAt || JSON.stringify(capabilitySettings(store, now, latestKey)) !== JSON.stringify(settings)) return { health };
      return { ...compareCapabilities(store, now, settings, pieces, mode === 'preview'), health };
    }, 'immediate');
  } catch (err) {
    if (health && currentRuntime()) return { health };
    throw err;
  }
}

function compareCapabilities(store: CapabilityStore, agent: Agent, settings: CapabilitySettings, pieces: Record<string, unknown>, preview: boolean): CapabilityResult {
  const prior = savedCapabilityAlerts(store.agentHold(agent.id, 'capability-alerts'));
  // An unread directory cannot clear a previous PATH warning.
  const inventory = Array.isArray(pieces.addedTools) && pieces.addedTools.length <= maxAddedTools && pieces.addedTools.every(
    (tool): tool is string => typeof tool === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,63}$/.test(tool))
    ? pieces.addedTools : undefined;
  const added = inventory ?? Object.keys(prior).filter(key => key.startsWith('tool.')).map(key => key.slice(5));
  const expected = pieces.expectedSearch;
  const search = expected === 'brave' || expected === 'duckduckgo' ? expected : undefined;
  const labels = capabilityLabels({ ...settings, search, tools: [...settings.tools, ...added] });
  const braveMissing = "Brave search isn't installed";
  const checkBrave = settings.needsBrave || (settings.searchPolicy?.awaitingFleetKey && prior.braveInstalled === braveMissing);
  if (checkBrave && search !== 'brave') labels.braveInstalled = braveMissing;
  if (preview) {
    const checks: Record<string, boolean | null> = {};
    for (const key of Object.keys(labels)) checks[key] = typeof pieces[key] === 'boolean' ? pieces[key] : null;
    checks.inventory = inventory ? true : null;
    checks.search ??= null;
    const unmanaged = !settings.searchPolicy || expected === null || pieces.ambiguous === true;
    return { checks, search: unmanaged ? null : search, searchActivationUnreported: pieces.searchActivationUnreported === true || undefined };
  }
  if (settings.searchPolicy && expected === undefined) {
    for (const key of ['search', 'searchInstalled']) if (prior[key]) labels[key] = prior[key];
  }
  // A switch of live provider must keep the same installation finding and acknowledgment.
  if (checkBrave) {
    if (prior.searchInstalled === braveMissing) {
      prior.braveInstalled = braveMissing;
      delete prior.searchInstalled;
    }
    if (labels.searchInstalled === braveMissing) {
      labels.braveInstalled = braveMissing;
      delete labels.searchInstalled;
    }
  }
  const next: Record<string, string> = {};
  for (const [key, label] of Object.entries(labels)) {
    const channel = settings.channels.find(c => key === 'connected.' + c.kind || key === 'route.' + c.kind);
    const identity = channel ? key + ':' + channel.identity : key;
    const unreadTool = !inventory && key.startsWith('tool.') && !settings.tools.includes(key.slice(5));
    const found = unreadTool ? undefined : pieces[key];
    if (found === false || (found !== true && prior[identity] === label)) next[identity] = label;
  }
  const fixed = Object.entries(prior).filter(([key, label]) => next[key] !== label).map(([, label]) => label);
  const missing = Object.entries(next).filter(([key, label]) => prior[key] !== label).map(([, label]) => label);
  if (missing.length || fixed.length) {
    if (Object.keys(next).length) store.setAgentHold(agent.id, 'capability-alerts', JSON.stringify(next));
    else store.clearAgentHold(agent.id, 'capability-alerts');
    if (missing.length) store.recordEvent(agent.id, 'capability.missing', { piece: missing.join('. ') });
    if (fixed.length) store.recordEvent(agent.id, 'capability.fixed', { piece: fixed.join('. ') });
    store.dropAttentionAckKeys(agent.id, fixed.map(label => 'capability:' + label));
  }
  return { capabilityAlerts: Object.values(next) };
}

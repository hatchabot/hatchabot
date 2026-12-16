import { SecretNotFoundError } from '../../secrets/secretStore.js';
import { GOOGLE_CLIENT_REF, parseOAuthClient } from '../google/googleConnections.js';
import { MEDIA_KEY_REF, SEARCH_KEY_REF } from '../settings/fleetKeys.js';
import type { ProvisionDeps } from './provisionDeps.js';

/** Values the agent has in the store and vault. A read failure withholds the diagnostic. */
export async function diagnosticCredentials(deps: Pick<ProvisionDeps, 'store' | 'secrets'>, id: string): Promise<string[]> {
  const { store, secrets } = deps;
  const agent = store.getAgent(id);
  if (!agent) throw new Error('Agent unavailable');
  const channels = store.listChannelsForAgent(id);
  const connections = store.listAgentConnections(id);
  const refs = new Set([
    ...channels.map(c => c.secretRef), ...store.listAgentEnv(id).map(e => e.secretRef),
    ...store.listDataSources(id).map(d => d.secretRef),
    ...connections.map(c => store.getConnection(c.connectionId)?.secretRef),
    connections.length ? GOOGLE_CLIENT_REF : undefined,
    store.getAIProfile(agent.aiProfileId)?.secretRef,
    agent.appliedProfileId && store.getAIProfile(agent.appliedProfileId)?.secretRef,
    `agent-call-token/${id}`, MEDIA_KEY_REF, SEARCH_KEY_REF,
  ]);
  const values = [agent.gatewayToken ?? ''];
  for (const ref of refs) {
    if (!ref) continue;
    const value = await secrets.get(ref).catch((err: unknown) => {
      if (err instanceof SecretNotFoundError) return undefined;
      throw err;
    });
    if (!value) continue;
    values.push(value);
    if (channels.some(c => c.kind === 'slack' && c.secretRef === ref)) {
      const { appToken, botToken } = JSON.parse(value);
      values.push(appToken, botToken);
    }
    if (ref === GOOGLE_CLIENT_REF) values.push(parseOAuthClient(value)?.clientSecret ?? '');
  }
  return values;
}

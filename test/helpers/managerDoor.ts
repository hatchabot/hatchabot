import { testWorld } from './testWorld.js';

/** The owner of managerDoor's agents, and how they ask. */
export const OWNER = 'owner-a';
export const AS_OWNER = { 'x-hatchabot-owner': OWNER };

export interface Card { confirmId: string; summary: string; note?: string; risk?: string }

/**
 * The Hatchabot agent (the manager) at its own door, over the real routes: `tool` is what it is
 * answered when it calls one, `cards` and `confirm` are its owner's list and Confirm. `agents` run
 * on the mock provider, the oldest first.
 */
export async function managerDoor(agents: Array<{ id: string; name: string; slug: string }>) {
  const { store, secrets, provider, f, register } = testWorld();
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'GPT', vendor: 'openai', kind: 'api_key', model: 'gpt-5', secretRef: 'ai/p1', createdAt: 'now' });
  await secrets.put('ai/p1', 'made-up-key');
  const routes = await register({ allowUnjailedOps: true });
  const refs: string[] = [];
  for (const [i, a] of agents.entries()) {
    const { runtimeRef } = await provider.provision({ agentId: a.id, slug: a.slug, workspace: { files: {}, configPatch: { agentId: a.slug, authMode: 'api-key' } }, env: {} } as never);
    await provider.start(runtimeRef);
    refs.push(runtimeRef);
    const at = new Date(Date.now() - (agents.length - i) * 3600_000).toISOString();
    store.insertAgent({ ...a, ownerId: OWNER, state: 'RUNNING', runtimeRef, aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: true, webOnly: true, createdAt: at, updatedAt: at } as never);
  }
  await f.inject({ method: 'POST', url: '/v1/ops-agent', headers: AS_OWNER, payload: {} });
  const manager = store.getOpsAgent(OWNER)!;
  store.setAgentState(manager.id, 'RUNNING');
  store.setOpsToken(manager.id, OWNER, 'key-123');
  const answer = async (name: string, args: Record<string, unknown> = {}) => ((await routes.opsDoor.handlers.mcp('key-123',
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })) as { result: { content: Array<{ text: string }>; isError: boolean } }).result;
  return {
    store, provider, f, refs, answer,
    tool: async (name: string, args: Record<string, unknown> = {}) => (await answer(name, args)).content[0]!.text,
    cards: async () => (await f.inject({ method: 'GET', url: '/v1/proposals', headers: AS_OWNER })).json().pending as Card[],
    confirm: (id: string) => f.inject({ method: 'POST', url: `/v1/proposals/${id}/confirm`, headers: AS_OWNER }),
  };
}

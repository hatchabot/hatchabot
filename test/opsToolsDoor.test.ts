import { describe, expect, it } from 'vitest';
import { testWorld } from './helpers/testWorld.js';

/**
 * What the management agent is actually offered, through its own door. The
 * agent reads this list once at start-up, so when it says "I have no tool for
 * that", the first question is whether the door still serves the old list.
 */

/** The store of the last door() made. */
let holds: ReturnType<typeof testWorld>['store'];

async function door() {
  const { store, f, register } = testWorld({ secrets: { put: async () => {}, get: async () => 'x', delete: async () => {} } });
  store.insertHost({ id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
  store.insertAIProfile({ id: 'p1', ownerId: 'o', name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'm', secretRef: 'ai/p1', createdAt: 'now' } as never);
  const routes = await register({
    channel: { kind: 'telegram', pool: { owns: () => false } } as never,
  });
  store.insertAgent({
    id: 'ops1', ownerId: 'o', name: 'Hatchabot', slug: 'hatchabot', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1',
    runtimeRef: 'docker://ops1', persona: '', sharedMemory: false, webOnly: true, ops: true, createdAt: 'now', updatedAt: 'now',
  } as never);
  store.setOpsToken('ops1', 'o', 'key-abc');
  holds = store;
  return routes.opsDoor.handlers;
}

describe('the tools the door serves', () => {
  it('writes down when a manager asked for its tool list, so a start can tell one that asked while no door was up (HB-1721)', async () => {
    const handlers = await door();
    const before = new Date().toISOString();
    await handlers.mcp('key-abc', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const listed = holds.agentHold('ops1', 'ops-tools-listed');
    expect(listed! >= before && listed! <= new Date().toISOString(), String(listed)).toBe(true);
    // Another method writes nothing.
    holds.clearAgentHold('ops1', 'ops-tools-listed');
    await handlers.mcp('key-abc', { jsonrpc: '2.0', id: 2, method: 'ping' });
    expect(holds.agentHold('ops1', 'ops-tools-listed')).toBeUndefined();
  });

  it('offers a base candidate WITH extra packages', async () => {
    const handlers = await door();
    const res = await handlers.mcp('key-abc', { jsonrpc: '2.0', id: 1, method: 'tools/list' }) as
      { result?: { tools?: Array<{ name: string; description?: string; inputSchema?: { properties?: Record<string, unknown> } }> } };
    const tools = res.result?.tools ?? [];
    const build = tools.find((t) => t.name === 'build_base_candidate');
    expect(build, 'build_base_candidate is on the menu').toBeDefined();
    // The exact thing the agent told its owner it could not do.
    expect(Object.keys(build!.inputSchema?.properties ?? {})).toContain('packages');
    expect(build!.description).toMatch(/packages/i);
  });
});

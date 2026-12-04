import { describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { Store } from '../src/store/store.js';
import { registerChannelRoutes } from '../src/api/chat/channelRoutes.js';
import { createPairingChanges } from '../src/orchestrator/channels/pairingChanges.js';

const deferred = () => {
  let resolve!: (value: any) => void;
  const promise = new Promise<any>(r => { resolve = r; });
  return { promise, resolve };
};
function world() {
  const db = new Database(':memory:'), store = new Store(db);
  store.insertHost({ id: 'h', ownerId: 'owner', kind: 'local', provider: 'mock', name: 'Test machine', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p', ownerId: 'owner', name: 'Test source', vendor: 'anthropic', kind: 'api_key', model: 'test-model', secretRef: 'fixture', createdAt: 'now' });
  store.insertAgent({ id: 'a', ownerId: 'owner', name: 'Test agent', slug: 'a', state: 'PROVISIONING', aiProfileId: 'p', hostId: 'h', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
  store.setAgentRuntimeRef('a', 'ref-a'); store.setAgentState('a', 'RUNNING');
  const first = deferred(), second = deferred(), restDoor = vi.fn(async () => undefined);
  const openDoor = vi.fn().mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);
  const routes = new Map<string, any>();
  const app = new Proxy({}, { get: (_o, method) => (path: string, ...args: any[]) => routes.set(`${String(method)} ${path}`, args.at(-1)) });
  // The pairing part with the door stubbed: openDoor answers when each test says.
  const knocks = { openDoor, restDoor, openDoorWhenFree() {}, kindForCode: vi.fn(), forgetKnocks() {} };
  const pairing = createPairingChanges({ store, trace: () => () => {}, providerFor: () => { throw new Error('no machine here'); }, isArchiving: () => false }, knocks as any);
  registerChannelRoutes(app as any, { store, deps: {}, trace: () => () => {}, ownedAgent: () => store.getAgent('a'),
    channels: { bots: {}, knocks, changes: {}, spares: {}, pairing } } as any);
  const route = routes.get('post /v1/agents/:id/allow-knocks');
  const request = (on: boolean) => {
    const reply = { status: 200, code(n: number) { this.status = n; return this; }, send(body: any) { return body; } };
    const result = route({ params: { id: 'a' }, body: { on } }, reply);
    return { reply, result };
  };
  return { db, store, first, second, request, restDoor };
}
const failed = { kind: 'telegram', why: 'fixture write failure' };
describe('knock setting request ownership (HB-1584)', () => {
  it.each([true, false])('older failure cannot undo a newer successful enable; older finishes first: %s', async olderFirst => {
    const w = world();
    try {
      const a = w.request(true), b = w.request(true);
      if (olderFirst) { w.first.resolve(failed); await a.result; w.second.resolve(undefined); }
      else { w.second.resolve(undefined); await b.result; w.first.resolve(failed); }
      expect(await a.result).toMatchObject({ allowKnocks: true });
      expect(a.reply.status).toBe(409);
      expect(await b.result).toEqual({ allowKnocks: true });
      expect(b.reply.status).toBe(200);
      expect(w.store.getAgent('a')!.allowKnocks).toBe(true);
      expect(w.restDoor).not.toHaveBeenCalled();
    } finally { w.db.close(); }
  });
  it.each([true, false])('two failed enables restore the settled false baseline; older finishes first: %s', async olderFirst => {
    const w = world();
    try {
      const a = w.request(true), b = w.request(true);
      if (olderFirst) { w.first.resolve(failed); await a.result; w.second.resolve(failed); }
      else { w.second.resolve(failed); await b.result; w.first.resolve(failed); }
      await Promise.all([a.result, b.result]);
      expect(w.store.getAgent('a')!.allowKnocks).toBe(false);
      expect(b.reply.status).toBe(502);
      expect(w.restDoor).toHaveBeenCalledTimes(1);
    } finally { w.db.close(); }
  });
  it('a successful disable is not superseded by the older enable completing', async () => {
    const w = world();
    try {
      const a = w.request(true);
      expect(await w.request(false).result).toEqual({ allowKnocks: false });
      w.first.resolve(undefined);
      expect(await a.result).toMatchObject({ allowKnocks: false });
      expect(a.reply.status).toBe(409);
      expect(w.store.getAgent('a')!.allowKnocks).toBe(false);
    } finally { w.db.close(); }
  });
});

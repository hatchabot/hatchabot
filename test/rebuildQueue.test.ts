import { describe, expect, it, vi } from 'vitest';
import { testWorld } from './helpers/testWorld.js';
import { beginOperation } from '../src/orchestrator/coordination/operations.js';
import { until } from './helpers/until.js';
import { quietOperations } from './helpers/quietOperations.js';
import { envSettings } from '../src/config/envCatalog.js';
import { setLiveSetting } from '../src/config/liveSettings.js';

/**
 * Rebuilding the fleet is a queue: several at a time, and the ones waiting say
 * so instead of spinning silently. A rebuild that checkpoints first makes an AI
 * call, so those stay few whatever the general limit is.
 */

const OWNER = 'o';
const H = { 'x-hatchabot-owner': OWNER };

let fleetNo = 0;
async function fleet(n: number, env: Record<string, string> = {}) {
  // Ids unique per world: the busy flag is process-wide, and a previous
  // world's rebuilds may still hold it when the next test starts.
  const tag = ++fleetNo;
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  const { store, provider, f, register } = testWorld({ secrets: { put: async () => {}, get: async () => 'x', delete: async () => {} } });
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'm', secretRef: 'ai/p1', createdAt: 'now' } as never);
  // Hold every rebuild open so the test can see how many run at once.
  let running = 0;
  let peak = 0;
  const release: Array<() => void> = [];
  vi.spyOn(provider, 'provision').mockImplementation(async (spec) => {
    running++; peak = Math.max(peak, running);
    await new Promise<void>((r) => release.push(() => { running--; r(); }));
    return { runtimeRef: `docker://${spec.agentId}` };
  });
  const routes = await register({
    channel: { kind: 'telegram', pool: { owns: () => false } } as never,
  });
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const id = `rq-${tag}-${i}`;
    ids.push(id);
    store.insertAgent({
      id, ownerId: OWNER, name: `A${i}`, slug: id, state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', runtimeRef: `docker://${id}`,
      persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now',
    } as never);
    // Its volume on this Docker, where a rebuild's first look asks for it (HB-1739).
    provider.seedVolume(`docker://${id}`);
  }
  /** How many the app lists as waiting their turn. */
  const queued = async () => ((await f.inject({ method: 'GET', url: '/v1/agents', headers: H })).json() as Array<{ queuedForRebuild?: boolean }>)
    .filter((a) => a.queuedForRebuild).length;
  /** The rebuild.skipped reasons of these agents, sorted. */
  const skipped = (of: string[]) => store.listEvents(of).filter((e) => e.event === 'rebuild.skipped').map((e) => (e.detail as { why?: string }).why).sort();
  return { store, f, ids, provider, queue: routes.services.lifecycle.queue, peak: () => peak, running: () => running, queued, skipped, releaseAll: () => release.splice(0).forEach((r) => r()) };
}

/** Every checkpoint turn of the fleet held open, and counted: how many now, the most at once, and letting go of those held. */
function holdCheckpointTurns(w: Awaited<ReturnType<typeof fleet>>) {
  let turns = 0, turnPeak = 0;
  const turnRelease: Array<() => void> = [];
  const realExec = w.provider.exec.bind(w.provider);
  vi.spyOn(w.provider, 'exec').mockImplementation(async (ref: string, argv: string[], o?: { timeoutMs?: number }) => {
    if (argv[0] !== 'agent') return realExec(ref, argv, o);
    turns++; turnPeak = Math.max(turnPeak, turns);
    await new Promise<void>((r) => turnRelease.push(() => { turns--; r(); }));
    return { code: 0, stdout: '', stderr: '' };
  });
  return { turns: () => turns, peak: () => turnPeak, release: () => turnRelease.splice(0).forEach((r) => r()) };
}

/**
 * How many checkpoint turns the fleet's queue runs at once: every agent is
 * rebuilt with a checkpoint, each turn held, until `expected` turns are held
 * and the rest listed as waiting (a gate of another size never shows that),
 * and none has started since.
 */
async function checkpointTurnsAtOnce(w: Awaited<ReturnType<typeof fleet>>, expected: number): Promise<number> {
  const turns = holdCheckpointTurns(w);
  try {
    for (const id of w.ids) expect((await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/rebuild`, headers: H, payload: { checkpoint: true } })).statusCode).toBe(202);
    const held = async () => turns.turns() === expected && await w.queued() === w.ids.length - expected;
    await until(`${expected} checkpoint turns held and the rest listed as waiting`, held);
    expect(await held()).toBe(true);
    return turns.peak();
  } finally {
    turns.release();
    w.releaseAll();
  }
}

describe('rebuilding the fleet', () => {
  it('runs several at a time, and the rest wait their turn visibly', async () => {
    const w = await fleet(8, { HATCHABOT_REBUILD_CONCURRENCY: '3' });
    try {
      for (const id of w.ids) await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/rebuild`, headers: H, payload: {} });
      // Every rebuild is held where it got to, so this is where they stay: three
      // at the provider, five in the queue. A gate of four never lists five
      // waiting; one of eight never lists any (HB-1631: was 100 ms of sleep).
      await until('three rebuilds at the provider and five listed as waiting', async () => w.running() === 3 && await w.queued() === 5);
      expect(w.peak()).toBe(3);                       // three at a time, not one, not all eight
      expect(await w.queued()).toBe(5); // the rest say they are waiting
    } finally {
      w.releaseAll();
      delete process.env.HATCHABOT_REBUILD_CONCURRENCY;
    }
  });

  it('admits the queued waiter when a callback throws before releasing its checkpoint slot', async () => {
    vi.stubEnv('HATCHABOT_CHECKPOINT_CONCURRENCY', '1');
    const w = await fleet(2).finally(() => vi.unstubAllEnvs());
    w.queue.setAtOnce(1);
    const [first, second] = w.ids as [string, string];
    const order: string[] = [];
    expect(w.queue.kickRebuild(first, { checkpoint: true, atTurn() { order.push(first); throw Error('fixture refusal'); } })).toBe(true);
    expect(w.queue.kickRebuild(second, { checkpoint: true, atTurn() { order.push(second); return false; } })).toBe(true);
    expect(order).toEqual([]);
    await w.queue.inFlight(first);
    await until('second rebuild entered after the first threw', () => order.includes(second));
    await w.queue.inFlight(second);
    expect(order).toEqual([first, second]);
  });

  it('finishing a rebuild after early release leaves the next checkpoint holder its slot', async () => {
    vi.stubEnv('HATCHABOT_CHECKPOINT_CONCURRENCY', '1');
    const w = await fleet(3).finally(() => vi.unstubAllEnvs());
    w.queue.setAtOnce(3);
    const turns = holdCheckpointTurns(w);
    const [first, second, third] = w.ids as [string, string, string];
    try {
      for (const id of [first, second, third]) expect(w.queue.kickRebuild(id, { checkpoint: true })).toBe(true);
      await until('first checkpoint', () => turns.turns() === 1);
      turns.release();
      await until('second checkpoint held while the first rebuild is at the provider', () => w.running() === 1 && turns.turns() === 1);
      w.releaseAll();
      await w.queue.inFlight(first);
      expect(await w.queued()).toBe(1);
      expect(turns.peak()).toBe(1);
      expect(w.queue.inFlight(third)).toBeDefined();
    } finally {
      await until('all three rebuilds finished', () => {
        turns.release();
        w.releaseAll();
        return w.ids.every(id => !w.queue.inFlight(id));
      });
    }
  });

  it('keeps checkpoint turns few, whatever the general limit is — and frees their slot once the turn ends', async () => {
    const w = await fleet(6, { HATCHABOT_REBUILD_CONCURRENCY: '6', HATCHABOT_CHECKPOINT_CONCURRENCY: '2' });
    // Hold every checkpoint turn open too, and count them.
    const turns = holdCheckpointTurns(w);
    try {
      for (const id of w.ids) expect((await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/rebuild`, headers: H, payload: { checkpoint: true } })).statusCode).toBe(202);
      // Held where they got to: two in their checkpoint turn (each past both
      // gates), four waiting for a checkpoint slot and listed as waiting. A
      // checkpoint gate of three never lists four (HB-1631: was 100 ms of sleep).
      await until('two checkpoint turns held and four rebuilds listed as waiting', async () => turns.turns() === 2 && await w.queued() === 4);
      expect(turns.peak()).toBe(2); // the AI source is the scarce thing here
      expect(w.peak()).toBe(0);  // nothing past its checkpoint yet
      // Each look lets the turns held so far end, until all six are at the provider.
      await until('all six rebuilding at once once their checkpoints ended', () => {
        turns.release();
        return w.peak() === 6;
      });
      expect(turns.peak()).toBe(2);
      expect(w.peak()).toBe(6); // all six rebuild at once once their checkpoints are done
    } finally {
      w.releaseAll();
      delete process.env.HATCHABOT_REBUILD_CONCURRENCY;
      delete process.env.HATCHABOT_CHECKPOINT_CONCURRENCY;
    }
  });

  // HB-1650: HATCHABOT_CHECKPOINT_CONCURRENCY is read as the queue is made, its own way:
  // a number rounded down (0, empty or not a number is 2), then 1 up to the rebuild limit.
  it.each([
    [undefined, '6', 2], ['', '6', 2], ['0', '6', 2], ['abc', '6', 2],
    ['1.9', '6', 1], ['-4', '6', 1], [' 3 ', '6', 3], ['9', '4', 4],
  ] as const)('checkpoint turns at once with HATCHABOT_CHECKPOINT_CONCURRENCY %j (rebuilds at once %s): %i', async (raw, atOnce, expected) => {
    vi.stubEnv('HATCHABOT_CHECKPOINT_CONCURRENCY', raw);
    vi.stubEnv('HATCHABOT_REBUILD_CONCURRENCY', atOnce);
    try {
      expect(await checkpointTurnsAtOnce(await fleet(5), expected)).toBe(expected);
    } finally { vi.unstubAllEnvs(); }
  });

  it('the checkpoint limit takes a missing, empty, 0 or malformed value from the catalogue, and a live value over the inherited one (HB-1650)', async () => {
    const was = envSettings.checkpointConcurrency.default;
    vi.stubEnv('HATCHABOT_REBUILD_CONCURRENCY', '6');
    try {
      envSettings.checkpointConcurrency.default = '3';
      for (const raw of [undefined, '0', 'abc']) {
        vi.stubEnv('HATCHABOT_CHECKPOINT_CONCURRENCY', raw);
        expect(await checkpointTurnsAtOnce(await fleet(5), 3), JSON.stringify(raw)).toBe(3);
      }
      envSettings.checkpointConcurrency.default = was;
      vi.stubEnv('HATCHABOT_CHECKPOINT_CONCURRENCY', '3');
      setLiveSetting('HATCHABOT_CHECKPOINT_CONCURRENCY', '1');
      expect(await checkpointTurnsAtOnce(await fleet(5), 1)).toBe(1);
    } finally {
      envSettings.checkpointConcurrency.default = was;
      vi.unstubAllEnvs();
    }
  });

  it('a rebuild that waited its turn is skipped if the agent was stopped or moved meanwhile (night review)', async () => {
    const w = await fleet(3, { HATCHABOT_REBUILD_CONCURRENCY: '1' });
    try {
      for (const id of w.ids) expect((await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/rebuild`, headers: H, payload: {} })).statusCode).toBe(202);
      await until('the first rebuild at the provider and two waiting', async () => w.running() === 1 && await w.queued() === 2);
      expect(w.peak()).toBe(1);
      const [, stopped, moved] = w.ids as [string, string, string];
      w.store['db'].prepare(`UPDATE agents SET state = 'STOPPED' WHERE id = ?`).run(stopped);
      w.store.setAgentMigratedTo(moved, 'Desktop (2026-09-28)');
      // Each look lets go what reached the provider; both that waited are judged at their turn.
      await until('both waiting rebuilds judged at their turn', () => { w.releaseAll(); return w.skipped([stopped, moved]).length === 2; });
      expect(w.peak()).toBe(1);
      expect(w.skipped([stopped, moved])).toEqual(['moved to another Hatchabot', 'stopped by its owner']);
      expect(w.store.getAgent(stopped)!.state).toBe('STOPPED');
    } finally {
      w.releaseAll();
      delete process.env.HATCHABOT_REBUILD_CONCURRENCY;
    }
  });

  it('a stopped agent whose move was held while its rebuild waited is not started at its turn (audit, 2026-10-20)', async () => {
    const w = await fleet(2, { HATCHABOT_REBUILD_CONCURRENCY: '1' });
    try {
      const [, held] = w.ids as [string, string];
      w.store['db'].prepare(`UPDATE agents SET state = 'STOPPED' WHERE id = ?`).run(held);
      for (const id of w.ids) expect((await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/rebuild`, headers: H, payload: {} })).statusCode).toBe(202);
      await until('the first rebuild at the provider and the stopped one waiting', async () => w.running() === 1 && await w.queued() === 1);
      // While it waits, a move to another Hatchabot begins and ends held: the copy stays stopped.
      beginOperation(quietOperations(w.store), 'migrate', held, { to: 'Desktop' })
        .hold('The other Hatchabot did not answer.', { actions: [{ action: 'retry', label: 'Ask again' }], recommended: 'retry' });
      const startSpy = vi.spyOn(w.provider, 'start');
      await until('the waiting rebuild judged at its turn', () => { w.releaseAll(); return w.skipped([held]).length > 0; });
      expect(w.skipped([held])).toEqual(['Move to another Hatchabot is not over']);
      expect(startSpy.mock.calls.some(([ref]) => ref === `docker://${held}`)).toBe(false);
      expect(w.store.getAgent(held)!.state).toBe('STOPPED');
    } finally {
      w.releaseAll();
      delete process.env.HATCHABOT_REBUILD_CONCURRENCY;
    }
  });

  it('tells the app how many run at once, so it can estimate', async () => {
    const w = await fleet(1, { HATCHABOT_REBUILD_CONCURRENCY: '6' });
    try {
      const cfg = (await w.f.inject({ method: 'GET', url: '/v1/config' })).json();
      expect(cfg.rebuildConcurrency).toBe(6);
    } finally {
      w.releaseAll();
      delete process.env.HATCHABOT_REBUILD_CONCURRENCY;
    }
  });
});

describe('the bodies of Rebuild and of a held operation\'s choice (HB-0814)', () => {
  it('Rebuild: no body is a plain rebuild; a field that is not true or false, or a body that is not an object, is a 400', async () => {
    const w = await fleet(2);
    try {
      const [a, b] = w.ids as [string, string];
      for (const payload of [{ checkpoint: 'yes' }, { stoppedWaits: 1 }, [true]]) {
        const r = await w.f.inject({ method: 'POST', url: `/v1/agents/${a}/rebuild`, headers: H, payload: payload as never });
        expect(r.statusCode, JSON.stringify(payload)).toBe(400);
      }
      expect((await w.f.inject({ method: 'POST', url: `/v1/agents/${a}/rebuild`, headers: H, payload: { checkpoint: 'yes' } })).json().error).toMatch(/^checkpoint: /);
      // Refused before the body is read, as before: one not found is still a 404.
      expect((await w.f.inject({ method: 'POST', url: '/v1/agents/nobody/rebuild', headers: H, payload: [true] as never })).statusCode).toBe(404);
      expect((await w.f.inject({ method: 'POST', url: `/v1/agents/${a}/rebuild`, headers: H })).statusCode).toBe(202);
      w.store['db'].prepare(`UPDATE agents SET state = 'STOPPED' WHERE id = ?`).run(b);
      const owed = await w.f.inject({ method: 'POST', url: `/v1/agents/${b}/rebuild`, headers: H, payload: { stoppedWaits: true, checkpoint: null } });
      expect(owed.statusCode).toBe(202);
      expect(owed.json()).toEqual({ rebuilding: false, atNextStart: true });
    } finally { w.releaseAll(); }
  });

  it('a held operation\'s choice: anything but a short action keeps its words', async () => {
    const w = await fleet(1);
    try {
      const op = beginOperation(quietOperations(w.store), 'migrate', w.ids[0]!, { to: 'Desktop' });
      op.hold('The other Hatchabot did not answer.', { actions: [{ action: 'retry', label: 'Ask again' }], recommended: 'retry' });
      for (const payload of [undefined, {}, { action: '' }, { action: 7 }, ['retry'], { action: 'x'.repeat(33) }]) {
        const r = await w.f.inject({ method: 'POST', url: `/v1/operations/${op.id}/recover`, headers: H, ...(payload === undefined ? {} : { payload: payload as never }) });
        expect(r.statusCode, JSON.stringify(payload)).toBe(400);
        expect(r.json().error).toBe('Say which choice: { "action": "…" } (one of the operation\'s recovery actions).');
      }
    } finally { w.releaseAll(); }
  });
});

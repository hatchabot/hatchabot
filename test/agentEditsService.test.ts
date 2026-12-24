import { afterEach, describe, expect, it } from 'vitest';
import { MACHINE_OWNER_ONLY } from '../src/api/routeContext.js';
import { beginOperation } from '../src/orchestrator/coordination/operations.js';
import { AgentEditBody, createAgentEdits, type AgentEditsDeps, type EditCaller } from '../src/orchestrator/lifecycle/agentEdits.js';
import { patchWorld, runningAgent, type PatchWorld } from './support/patchWorld.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { ok, deferred, dirs, closers, world } from './helpers/agentRoutesWorld.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { quietOperations } from './helpers/quietOperations.js';

/**
 * The agent edits service on its own (HB-0825): its refusals are values,
 * nothing it is handed runs on one, and the change goes on in the same tick
 * as its last look at the source (HB-0570). What PATCH /v1/agents/:id
 * answers, and in which order, is pinned through HTTP in
 * agentEditRefusals.test.ts and agentEditEffects.test.ts.
 *
 * The data is made up.
 */
const worlds: PatchWorld[] = [];
afterEach(async () => {
  for (const w of worlds.splice(0)) { w.routes?.stop(); await w.f.close(); }
});

async function service(over: Partial<AgentEditsDeps> = {}) {
  const w = await patchWorld();
  worlds.push(w);
  const id = await runningAgent(w);
  w.store.insertAIProfile({ id: 'p2', ownerId: w.owner, name: 'Source p2', vendor: 'anthropic', kind: 'api_key', model: 'claude-sonnet-5', secretRef: 'ai/p2', createdAt: 'now' } as never);
  const looks: string[] = [];
  const store = new Proxy(w.store, {
    get(target, key, recv) {
      const v = Reflect.get(target, key, recv);
      if (key !== 'getAIProfile') return typeof v === 'function' ? v.bind(target) : v;
      return (pid: string) => {
        looks.push(`look:${pid}`);
        // Anything that runs after this look, before the change goes on.
        queueMicrotask(() => looks.push('tick'));
        return target.getAIProfile(pid);
      };
    },
  });
  // What only the change asks for: none of it is reached by the checks.
  const notByCheck = (what: string) => () => { throw new Error(`the checks asked for ${what}`); };
  const edits = createAgentEdits({
    withCoreFilesTurn: (_id, change) => change(),
    trace: notByCheck('trace'), providerFor: notByCheck('providerFor'), channel: w.channel, agentGone: notByCheck('agentGone'),
    withSourceHold: notByCheck('withSourceHold'), inLimitsTurn: notByCheck('inLimitsTurn'), applyCurrentLimits: notByCheck('applyCurrentLimits'),
    setMemoryCap: notByCheck('setMemoryCap'), setSwapAllowance: notByCheck('setSwapAllowance'), tellMemoryBudget: notByCheck('tellMemoryBudget'),
    detachClassIfDrifted: notByCheck('detachClassIfDrifted'), oweRebuild: notByCheck('oweRebuild'), rebuildOrOwe: notByCheck('rebuildOrOwe'),
    applyCronTriggers: notByCheck('applyCronTriggers'), applyFilesCap: notByCheck('applyFilesCap'), forgetBotName: notByCheck('forgetBotName'),
    connectorFor: notByCheck('connectorFor'), renameChannelBot: notByCheck('renameChannelBot'), view: notByCheck('view'),
    store, secrets: w.secrets, searchServiceOn: () => false,
    imagePinCheck: async () => ({ sameImage: false }),
    finalModelCheck: async () => ({}),
    ...over,
  });
  const caller: EditCaller = { ownerId: w.owner, ownsLocalHost: () => true, holdName: () => true, stepUp: () => undefined, ledger: () => undefined };
  return { w, id, edits, caller, looks };
}

describe('the agent edits service', () => {
  it('answers a machine-owner refusal in the routes\' words', async () => {
    const { w, id, edits, caller } = await service();
    let went = false;
    const out = await edits.check(w.store.getAgent(id)!, { image: 'hatchabot-runtime:trial' }, { ...caller, ownsLocalHost: () => false }, async () => { went = true; return 'went'; });
    expect(out).toEqual({ ok: false, status: 403, error: MACHINE_OWNER_ONLY });
    expect(went).toBe(false);
  });

  it('requires folder step-up before applying an edit and while committing its additions', async () => {
    let applying = false;
    const { w, id, edits, caller } = await service({
      withSourceHold: async (_source, change) => { applying = true; return change(); },
      agentGone: () => false,
    });
    const folder = mkdtempSync(join(tmpdir(), 'shared-'));
    dirs.push(folder);
    const refusal = { ok: false as const, status: 401, error: 'Second factor required', extra: { secondFactor: 'step-up' } };
    const ask = { sharedPaths: [folder] };
    for (const expiresDuringApply of [false, true]) {
      applying = false;
      const result = await edits.edit(w.store.getAgent(id)!, ask, {
        ...caller, stepUp: () => !expiresDuringApply || applying ? refusal : undefined,
      });
      expect(result).toEqual(refusal);
      expect(applying).toBe(expiresDuringApply);
      expect(w.store.getAgent(id)!.sharedPaths ?? []).toEqual([]);
    }
  });

  it('a refusal is a value with what goes beside its words; nothing it was handed runs', async () => {
    const { w, id, edits, caller } = await service();
    const op = beginOperation(quietOperations(w.store), 'move-host', id, {});
    let went = false;
    const out = await edits.check(w.store.getAgent(id)!, { browser: true }, caller, async () => { went = true; return 'went'; });
    expect(out).toEqual({ ok: false, status: 409, error: 'Move to another machine is under way — wait for it to finish.', extra: { operation: op.id } });
    expect(went).toBe(false);
    expect(await edits.check(w.store.getAgent(id)!, {}, caller, async () => 'went')).toEqual({ ok: false, status: 400, error: 'Nothing to update' });
  });

  it('the change goes on in the tick of its last look at the source, after the runtime check', async () => {
    let checked = false;
    const { w, id, edits, caller, looks } = await service({ finalModelCheck: async () => { checked = true; await new Promise((r) => setTimeout(r, 5)); return {}; } });
    const out = await edits.check(w.store.getAgent(id)!, { aiProfileId: 'p2' }, caller, async (edit) => {
      looks.push('then');
      return edit;
    });
    expect(checked).toBe(true);
    expect(looks.slice(-3)).toEqual(['look:p2', 'then', 'tick']);
    expect(out).toMatchObject({ switchingProfile: true, target: { id: 'p2' }, dropRuntimePin: false });
  });

  it('its body: what PATCH /v1/agents/:id parses', () => {
    expect(AgentEditBody.safeParse({ name: '  Larder ', memoryCap: null }).data).toEqual({ name: 'Larder', memoryCap: null });
    expect(AgentEditBody.safeParse({ nonsense: 1 }).data).toEqual({});
  });
});

const OWNER = 'user-owner';

const H = { 'x-hatchabot-owner': OWNER };

afterEach(async () => {
  for (const c of closers.splice(0)) await c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('two renames to one name at once (HB-0305)', () => {
  it('one wins and the other is refused', async () => {
    const w = await world();
    await w.agent('one'); await w.agent('two');
    const gate = deferred();
    let calls = 0;
    w.provider.info = (async () => { calls++; await gate.promise; return {}; }) as never;
    (w.provider as unknown as { updateMemory(): Promise<void> }).updateMemory = async () => {};
    const first = w.f.inject({ method: 'PATCH', url: '/v1/agents/one', headers: H, payload: { name: 'Pantry', memoryCap: '2g' } });
    while (calls < 1) await new Promise((r) => setImmediate(r));
    const second = await w.f.inject({ method: 'PATCH', url: '/v1/agents/two', headers: H, payload: { name: 'pantry', memoryCap: '2g' } });
    expect(second.statusCode).toBe(409);
    gate.resolve();
    expect((await first).statusCode).toBe(200);
    expect(w.store.listAgents(OWNER).filter((a) => a.name.toLowerCase() === 'pantry').map((a) => a.id)).toEqual(['one']);
    // Answered, the hold is gone: another name goes through.
    expect((await w.f.inject({ method: 'PATCH', url: '/v1/agents/two', headers: H, payload: { name: 'Cellar' } })).statusCode).toBe(200);
  });

  it('a create with the name a rename is saving is refused until the rename answers', async () => {
    const w = await world();
    await w.agent('one');
    const gate = deferred();
    let calls = 0;
    w.provider.info = (async () => { calls++; await gate.promise; return {}; }) as never;
    (w.provider as unknown as { updateMemory(): Promise<void> }).updateMemory = async () => {};
    const rename = w.f.inject({ method: 'PATCH', url: '/v1/agents/one', headers: H, payload: { name: 'Kitchen', memoryCap: '2g' } });
    while (calls < 1) await new Promise((r) => setImmediate(r));
    const created = await w.f.inject({ method: 'POST', url: '/v1/agents', headers: H, payload: { name: 'kitchen', hostId: 'h1', aiProfileId: 'p1', telegram: false } });
    expect(created.statusCode).toBe(409);
    expect(created.json().error).toMatch(/being renamed/);
    gate.resolve();
    expect((await rename).statusCode).toBe(200);
    expect(w.store.listAgents(OWNER).filter((a) => a.name.toLowerCase() === 'kitchen').map((a) => a.id)).toEqual(['one']);
  });
});

describe('context caps (HB-0312, HB-0318)', () => {
  /** A config entry the cap code reads and writes, as openclaw.json holds it. */
  const statefulConfig = (w: Awaited<ReturnType<typeof world>>, hold?: { entered: ReturnType<typeof deferred>; gate: ReturnType<typeof deferred> }) => {
    const cfg: { entry?: unknown } = {};
    let first = true;
    w.provider.execShell = async () => {
      if (hold && first) { first = false; hold.entered.resolve(); await hold.gate.promise; }
      return ok(cfg.entry === undefined ? '' : JSON.stringify(cfg.entry));
    };
    w.provider.exec = async (_r, a) => {
      if (a[0] === 'config' && a[1] === 'set') cfg.entry = JSON.parse(a[3]!);
      if (a[0] === 'config' && a[1] === 'unset') cfg.entry = undefined;
      return ok();
    };
    return cfg;
  };

  it('a cap removed during its first apply is not left in the config (HB-0312)', async () => {
    const w = await world();
    await w.agent('cap');
    const hold = { entered: deferred(), gate: deferred() };
    const cfg = statefulConfig(w, hold);
    const apply = w.f.inject({ method: 'PUT', url: '/v1/agents/cap/context-cap', headers: H, payload: { tokens: 100000 } });
    await hold.entered.promise;
    const clear = w.f.inject({ method: 'PUT', url: '/v1/agents/cap/context-cap', headers: H, payload: { tokens: null } });
    await new Promise((r) => setTimeout(r, 20));
    hold.gate.resolve();
    const [a, c] = await Promise.all([apply, clear]);
    expect(a.statusCode).toBe(200);
    expect(c.json().outcome).toBe('applied');
    expect(JSON.stringify(cfg.entry ?? null)).not.toContain('contextTokens');
    expect(w.store.getContextCap('cap')).toBeUndefined();
  });

  it('a cap changed while stopped is written by the steward once it runs, on the same model (HB-0318)', async () => {
    const w = await world();
    await w.agent('stopped');
    const cfg = statefulConfig(w);
    cfg.entry = { models: [{ id: 'claude-sonnet-5', name: 'Sonnet', contextTokens: 100000 }] };
    await w.provider.stop('mock://stopped');
    w.store.setAgentState('stopped', 'STOPPED');
    w.store.setContextCap('stopped', 100000, '2026-10-01T00:00:00.000Z');
    w.store.markContextCapApplied('stopped', 'anthropic/claude-sonnet-5', '2026-10-01T00:00:00.000Z');
    expect((await w.f.inject({ method: 'PUT', url: '/v1/agents/stopped/context-cap', headers: H, payload: { tokens: 200000 } })).json().outcome).toBe('pending');
    expect((await w.f.inject({ method: 'POST', url: '/v1/agents/stopped/start?wait=1', headers: H, payload: {} })).statusCode).toBe(200);
    expect((await w.f.inject({ method: 'POST', url: '/v1/ai-profiles/usage/sample', headers: H, payload: {} })).statusCode).toBe(200);
    expect(JSON.stringify(cfg.entry)).toContain('"contextTokens":200000');
    const cap = w.store.getContextCap('stopped')!;
    expect(cap.appliedAt! >= cap.setAt).toBe(true);
    // Written once: the next pass has nothing to do.
    const writes = () => w.provider.execLog.length;
    const n = writes();
    expect((await w.f.inject({ method: 'POST', url: '/v1/ai-profiles/usage/sample', headers: H, payload: {} })).statusCode).toBe(200);
    expect(writes()).toBe(n);
  });
});

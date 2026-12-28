import { describe, it, expect, vi } from 'vitest';
import { Broker, followOperation } from '../src/mgmt/broker.js';
import { HttpApiClient } from '../src/mgmt/apiClient.js';
import { PendingStore } from '../src/mgmt/pendingStore.js';
import { REST_BY_NAME } from '../src/mgmt/restTools.js';
import { MANIFEST } from '../src/mgmt/tools.js';

/** What the Hatchabot agent's tools (src/mgmt) propose, and say once a change is confirmed or an operation answers. */

// ---- the Hatchabot agent's tools (src/mgmt) ---------------------------------
const WHO = { ownerId: 'user-owner', chatId: 7001, fromUserId: 7002 };

const KITCHEN = { id: 'a1', name: 'Kitchen', slug: 'kitchen', state: 'RUNNING', aiProfileId: 'p1' };

function manager(request: (method: string, path: string, body?: unknown) => Promise<unknown>) {
  const pending = new PendingStore();
  const broker = new Broker(new HttpApiClient(request), pending);
  broker.setMode(true);
  const propose = async (tool: string, input: Record<string, unknown>) => {
    const r = await broker.handleTool(tool, input, WHO);
    if (!r.ok || !('pending' in r)) throw new Error(`no card: ${JSON.stringify(r)}`);
    return r.pending;
  };
  const confirm = async (tool: string, input: Record<string, unknown>) => {
    const card = await propose(tool, input);
    const done = await broker.confirm(card.confirmId, 'confirm', WHO);
    if (!done.ok) throw new Error(done.reason);
    return done.text;
  };
  return { broker, pending, propose, confirm };
}

describe('manager: a card says how much care it deserves (HB-2149)', () => {
  it('one that rebuilds the agent, or settles where it runs, is marked', async () => {
    const operation = { agentId: 'a1', kindLabel: 'Move', recovery: { actions: [{ action: 'start-here', label: 'Start it here' }] } };
    const { propose, pending } = manager(async (_m, path) => (path === '/v1/agents' ? [KITCHEN] : path === '/v1/operations/op_1' ? operation : {}));
    const risk = async (tool: string, input: Record<string, unknown>) => pending.peek((await propose(tool, input)).confirmId)!.risk;
    expect(await risk('add_slack', { agent: 'a1' })).toBe('disruptive');
    expect(await risk('add_discord', { agent: 'a1' })).toBe('disruptive');
    expect(await risk('recover_operation', { operation: 'op_1', action: 'start-here' })).toBe('careful');
    expect(await risk('checkpoint_memory', { agent: 'a1' })).toBe('routine');
  });

  it('none whose words say it rebuilds or restarts an agent is called routine', () => {
    const says = (name: string, description: string) => /\b(rebuil[dt]|restart)/i.test(`${description} ${String(REST_BY_NAME.get(name)?.card ?? '')}`) || !!REST_BY_NAME.get(name)?.rebuildAfter;
    const changes = MANIFEST.flatMap((t) => (t.tier === 'mutate' ? [t] : []));
    expect(changes.filter((t) => says(t.name, t.description)).length).toBeGreaterThan(10);
    expect(changes.filter((t) => t.risk === 'routine' && says(t.name, t.description)).map((t) => t.name)).toEqual([]);
  });
});

describe('manager: a source name more than one source has (audit #076)', () => {
  const sources = [{ id: 'src-alder', name: 'Family plan' }, { id: 'src-birch', name: 'Family plan' }, { id: 'src-cedar', name: 'Work key' }];
  const api = async (_m: string, path: string) => (path === '/v1/agents' ? [KITCHEN] : path === '/v1/ai-profiles' ? sources : {});

  it('is refused with the ids to choose from, and no card', async () => {
    const r = await manager(api).broker.handleTool('set_source', { agent: 'a1', source: 'family PLAN' }, WHO);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error.message).toMatch(/More than one AI source is called "family PLAN": src-alder, src-birch/);
  });

  it('chosen by id, the card names which one', async () => {
    const { propose, pending } = manager(api);
    const card = await propose('set_source', { agent: 'a1', source: 'src-birch' });
    expect(card.summary).toContain('Family plan (src-birch)');
    expect(pending.peek(card.confirmId)!.resolved.rest!.call.body).toEqual({ aiProfileId: 'src-birch' });
    // A unique name is still enough, and its card needs no id.
    const plain = await propose('set_source', { agent: 'a1', source: 'work key' });
    expect(plain.summary).toContain('"Work key"');
    expect(pending.peek(plain.confirmId)!.resolved.rest!.call.body).toEqual({ aiProfileId: 'src-cedar' });
  });
});

describe('manager: what a confirmed change actually did (audit #077, #078)', () => {
  const api = (answers: Record<string, unknown>) => async (method: string, path: string) => {
    if (path === '/v1/agents') return [KITCHEN];
    if (path.endsWith('/available-models')) return { models: ['claude-haiku-4-5'] };
    if (path.includes('/model-check')) return { from: 'claude-opus-4-8', evidence: '', warnings: [], downgrade: false };
    const key = `${method} ${path}`;
    return key in answers ? answers[key] : {};
  };

  it('set_model that the runtime refused is a failure, with the way on', async () => {
    const { confirm } = manager(api({ 'POST /v1/agents/a1/model': { model: 'claude-haiku-4-5', live: false, staged: false, rebuild: false, failed: true } }));
    const text = await confirm('set_model', { agent: 'a1', model: 'claude-haiku-4-5' });
    expect(text).toMatch(/^⚠ Failed — /);
    expect(text).toMatch(/did not take claude-haiku-4-5.*still answers on its old model.*rebuild_agent/);
  });

  it('set_model says live, staged, waiting for a rebuild, or only recorded', async () => {
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ live: true }, /^✅ .*\nIt answers on claude-haiku-4-5 from its next message\./],
      [{ staged: true }, /^✅ .*\nIt is stopped: claude-haiku-4-5 is written to it/],
      [{ rebuild: true, rebuildReason: 'The current container cannot apply this model.' }, /^✅ .*\nThe current container cannot apply this model/],
      [{}, /^✅ .*\nRecorded, but not on the agent yet/],
    ];
    for (const [how, said] of cases) {
      const { confirm } = manager(api({ 'POST /v1/agents/a1/model': { model: 'claude-haiku-4-5', live: false, staged: false, rebuild: false, failed: false, ...how } }));
      expect(await confirm('set_model', { agent: 'a1', model: 'claude-haiku-4-5' })).toMatch(said);
    }
  });

  it('checkpoint_memory whose turn did not complete is a failure with the reason', async () => {
    const { confirm } = manager(api({ 'POST /v1/agents/a1/checkpoint': { ok: false, saved: false, error: "Couldn't save to memory — the agent's AI source didn't complete the turn." } }));
    const text = await confirm('checkpoint_memory', { agent: 'a1' });
    expect(text).toMatch(/^⚠ Failed — .*Couldn't save to memory/);
  });

  it('checkpoint_memory with nothing confirmed saved says so; a real save is a plain ✅', async () => {
    const unsure = manager(api({ 'POST /v1/agents/a1/checkpoint': { ok: true, saved: false, nothingNew: false, note: "It finished, but its memory files couldn't be checked, so it isn't known whether anything was saved." } }));
    expect(await unsure.confirm('checkpoint_memory', { agent: 'a1' })).toMatch(/^✅ .*\nIt finished, but its memory files couldn't be checked/);
    const saved = manager(api({ 'POST /v1/agents/a1/checkpoint': { ok: true, saved: true, notified: 1 } }));
    expect(await saved.confirm('checkpoint_memory', { agent: 'a1' })).toBe('✅ 📝 Save "Kitchen"\'s current conversation into its memory');
  });

  it('archive_agent passes on that the conversation was not saved first', async () => {
    const { confirm } = manager(api({ 'POST /v1/agents/a1/archive': { ...KITCHEN, state: 'ARCHIVED', checkpointWarning: "Archived, but couldn't save the conversation to memory first." } }));
    expect(await confirm('archive_agent', { agent: 'a1' })).toMatch(/^✅ .*\n⚠ Archived, but couldn't save the conversation to memory first\./);
  });
});

describe('manager: an operation answer already held or over (audit #079)', () => {
  const held = {
    id: 'op_m1', status: 'held', kind: 'move-host', agentId: 'a1',
    outcome: "Moving to Garden Runner was interrupted, and Garden Runner isn't answering.",
    recovery: { actions: [{ action: 'retry', label: 'Try again when Garden Runner is back' }, { action: 'put-back', label: 'Put it back on Home box' }], recommended: 'retry' },
  };

  it('recover_operation that is held again says so, with the choices, and polls nothing', async () => {
    const seen: string[] = [];
    const { confirm } = manager(async (method, path) => {
      seen.push(`${method} ${path}`);
      if (path === '/v1/agents') return [KITCHEN];
      if (path === '/v1/operations/op_m1') return held;
      if (method === 'POST' && path === '/v1/operations/op_m1/recover') return { operation: held, agent: KITCHEN };
      throw new Error(`unexpected ${method} ${path}`);
    });
    const text = await confirm('recover_operation', { operation: 'op_m1', action: 'retry' });
    expect(text).toContain("Garden Runner isn't answering");
    expect(text).toContain('It is waiting for the owner\'s choice (recover_operation op_m1): "retry" — Try again when Garden Runner is back; "put-back" — Put it back on Home box.');
    expect(seen.filter((x) => x === 'POST /v1/operations/op_m1/recover')).toHaveLength(1);
    expect(seen.filter((x) => x === 'GET /v1/operations/op_m1')).toHaveLength(1); // the card's own look-up, no polling after
  });

  it('an answer that already failed throws its outcome; one that succeeded says its outcome', async () => {
    const get = vi.fn(async () => ({}));
    await expect(followOperation({ operation: { id: 'op_f', status: 'failed', outcome: 'Garden Runner refused the copy.' } }, get)).rejects.toThrow('Garden Runner refused the copy.');
    await expect(followOperation({ operation: { id: 'op_r', status: 'rolled_back', outcome: 'Put back as it was.' } }, get)).rejects.toThrow('Put back as it was.');
    expect(await followOperation({ operation: { id: 'op_s', status: 'succeeded', outcome: 'Moved to Garden Runner.' } }, get)).toBe('Moved to Garden Runner.');
    expect(get).not.toHaveBeenCalled();
  });

  it("an agent's own record carrying its held operation is not this call's answer", async () => {
    const get = vi.fn(async () => ({}));
    expect(await followOperation({ ...KITCHEN, operation: held }, get)).toBeUndefined();
    expect(await followOperation({ restored: ['MEMORY.md'] }, get)).toBeUndefined();
    expect(get).not.toHaveBeenCalled();
  });
});

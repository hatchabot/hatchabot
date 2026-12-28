import { describe, expect, it, vi } from 'vitest';
import { gate } from './support/patchWorld.js';
import { sourceDatabase } from './helpers/sourceDatabase.js';
import * as workState from '../src/store/agentWorkState.js';
import Database from 'better-sqlite3';
import { Store } from '../src/store/store.js';
import { createAgentDefinition, type AgentDefinition } from '../src/orchestrator/definition/agentDefinition.js';
import { createCoreFileTurns } from '../src/orchestrator/files/coreFileTurns.js';
import { workspacePath } from '../src/orchestrator/files/coreFiles.js';
import { MAX_FILE_BYTES } from '../src/orchestrator/files/snapshots.js';
import { clearBusy, markBusy } from '../src/orchestrator/coordination/busy.js';
import type { Agent, TemplateParam } from '../src/domain/types.js';
import type { ExecResult } from '../src/providers/provider.js';
import { templateFileHashes } from '../src/domain/templateParams.js';

/**
 * The definition service (HB-0808 step 15, part C), driven as
 * src/api/agents/definitionRoutes.ts drives it, with no HTTP server: a real store
 * on an in-memory database, the real core-files turns, and containers whose
 * core files are a Map the test reads and writes.
 */
const OWNER = 'user-owner';
const TOWN: TemplateParam = { key: 'town', label: 'Town', required: false, type: 'text', default: 'Springfield', target: 'soul' };
const KEY: TemplateParam = { key: 'api_key', label: 'Key', required: false, type: 'text', target: 'env' };

interface World {
  store: Store; d: AgentDefinition;
  /** Each agent's files, by their path in the container. */
  files: Map<string, string>;
  /** Paths whose write fails. */
  failWrites: Set<string>;
  /** Paths whose next write lands, but answers as a timed-out failure. */
  landsButFails: Set<string>;
  /** Paths whose reads and writes are not run: the machine does not answer. */
  outOfReach: Set<string>;
  /** The core-files turns taken, and the AGENTS.md syncs asked for, in order. */
  asked: string[];
  agent(id: string, o?: { state?: 'STOPPED'; parent?: string; params?: TemplateParam[]; values?: Record<string, string>; soul?: string; agents?: string }): Agent;
}

function world(beforeTurn?: (id: string) => Promise<void>, store = new Store(new Database(':memory:'))): World {
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
  const w = { store, files: new Map(), failWrites: new Set(), landsButFails: new Set(), outOfReach: new Set(), asked: [] } as unknown as World;
  const provider = {
    exec: async (): Promise<ExecResult> => ({ code: 0, stdout: '', stderr: '' }),
    execShell: async (_ref: string, script: string): Promise<ExecResult> => {
      const read = /^(?:head -c \d+|node -) ("[^"]*")/.exec(script);
      if (read) {
        const path = JSON.parse(read[1]!) as string;
        if (w.outOfReach.has(path)) return { code: 255, stdout: '', stderr: '', unreachable: true };
        const text = w.files.get(path);
        return text === undefined ? { code: 0, stdout: '', stderr: '' } : { code: 0, stdout: text, stderr: text === '' ? 'hatchabot:empty-file' : '' };
      }
      if (script.includes('mv -fT -- ')) {
        const b64 = JSON.parse(/echo ("[^"]*") \| base64 -d/.exec(script)![1]!) as string;
        const path = JSON.parse(/mv -fT -- \S+ ("[^"]*");/.exec(script)![1]!) as string;
        if (w.outOfReach.has(path)) return { code: 255, stdout: '', stderr: '', unreachable: true };
        if (w.failWrites.has(path)) return { code: 1, stdout: '', stderr: 'disk full' };
        w.files.set(path, Buffer.from(b64, 'base64').toString('utf8'));
        if (w.landsButFails.delete(path)) return { code: 1, stdout: '', stderr: '', timedOut: true };
        return { code: 0, stdout: '', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  const turns = createCoreFileTurns({ store, agentGone: (id) => !store.getAgent(id) });
  w.d = createAgentDefinition({
    store, providerFor: () => provider as never, trace: () => () => {},
    withCoreFilesTurn: async (id, fn, waitMs) => { w.asked.push(`turn ${id}`); if (beforeTurn) await beforeTurn(id); return turns.withCoreFilesTurn(id, fn, waitMs); },
    freshRunning: turns.freshRunning,
    syncDocsHeld: async (a) => { w.asked.push(`sync ${a.id}`); },
  });
  w.agent = (id, o = {}) => {
    store.insertAgent({
      id, ownerId: OWNER, name: `Agent ${id}`, slug: id, state: 'PROVISIONING', aiProfileId: 'p1', hostId: 'h1',
      persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now',
    } as unknown as Agent);
    store.setAgentRuntimeRef(id, `ref-${id}`);
    store.setAgentState(id, 'RUNNING');
    if (o.state === 'STOPPED') store.setAgentState(id, 'STOPPED');
    if (o.parent) store.setAgentParent(id, o.parent);
    if (o.params) store.setAgentParameters(id, o.params);
    if (o.values) store.setAgentParamState(id, o.values);
    if (o.soul !== undefined) w.files.set(workspacePath(id, 'SOUL.md'), o.soul);
    if (o.agents !== undefined) w.files.set(workspacePath(id, 'AGENTS.md'), o.agents);
    return store.getAgent(id)!;
  };
  return w;
}

/** As the route does it: the checks, the busy check, the change. */
async function apply(w: World, a: Agent, body: { values?: unknown; reset?: unknown }) {
  const ready = w.d.values.prepare(a, body);
  if (!ready.ok) return ready;
  return ready.body();
}

describe('setup values', () => {
  it('refuses, in its words and its order, an agent with no fields, only env fields, not running, and a body that asks nothing', () => {
    const w = world();
    expect(w.d.values.prepare(w.agent('none'), { values: {} })).toEqual({ ok: false, status: 400, error: 'This agent declares no setup fields — add them first: its Personality tab → Setup fields.' });
    expect(w.d.values.prepare(w.agent('env', { params: [KEY] }), { values: {} })).toMatchObject({ ok: false, status: 400, error: expect.stringMatching(/^All of this agent's setup fields are env credentials/) });
    expect(w.d.values.prepare(w.agent('off', { params: [TOWN], state: 'STOPPED' }), {})).toEqual({ ok: false, status: 409, error: 'Start the agent to change its setup values.' });
    const a = w.agent('a', { params: [TOWN] });
    expect(w.d.values.prepare(a, {})).toEqual({ ok: false, status: 400, error: 'Send { values } to apply, or { reset: true } to restore defaults.' });
    expect(w.d.values.prepare(a, { values: { town: 5 } })).toEqual({ ok: false, status: 400, error: 'Malformed setup values.' });
    expect(w.d.values.prepare(a, { values: { town: 'Shelbyville' } }).ok).toBe(true);
    expect(w.asked).toEqual([]); // nothing is written before the route's busy check
  });

  it('seeds a master\'s layer from its own files on its first edit, renders them in its files turn, snapshot first', async () => {
    const w = world();
    const m = w.agent('m', { params: [TOWN], soul: '# The soul of {{town}}\n', agents: 'Rules for {{ town }}.\n' });
    expect(await apply(w, m, { values: { town: 'Shelbyville' } })).toEqual({ ok: true, body: { applied: true, values: { town: 'Shelbyville' } } });
    expect(w.files.get(workspacePath('m', 'SOUL.md'))).toBe('# The soul of Shelbyville\n');
    expect(w.files.get(workspacePath('m', 'AGENTS.md'))).toBe('Rules for Shelbyville.\n');
    const now = w.store.getAgent('m')!;
    expect(now.paramValues).toEqual({ town: 'Shelbyville' });
    expect(now.paramFiles).toMatchObject({ soul: '# The soul of {{town}}\n', agents: 'Rules for {{ town }}.\n' });
    expect(w.store.listSnapshots('m').map((s) => s.reason)).toEqual(['pre-params']);
    // Named for why it was taken, not as one taken by hand.
    expect(w.store.listSnapshots('m').map((s) => s.label)).toEqual(['before its setup values or definition changed']);
    expect(w.asked).toEqual(['turn m']);
    // A reset renders the defaults from the stored layer.
    expect(await apply(w, w.store.getAgent('m')!, { reset: true })).toMatchObject({ ok: true, body: { values: { town: 'Springfield' } } });
    expect(w.files.get(workspacePath('m', 'SOUL.md'))).toBe('# The soul of Springfield\n');
  });

  it('says so when the files have no placeholders, and writes nothing', async () => {
    const w = world();
    const m = w.agent('m', { params: [TOWN], soul: '# Plain\n', agents: 'Plain rules.\n' });
    const r = await apply(w, m, { values: { town: 'Shelbyville' } });
    expect(r).toMatchObject({ ok: false, status: 400, error: expect.stringMatching(/^No \{\{placeholders\}\} found/) });
    expect(w.files.get(workspacePath('m', 'SOUL.md'))).toBe('# Plain\n');
    expect(w.store.getAgent('m')!.paramValues).toBeUndefined();
  });

  it('puts SOUL.md back when AGENTS.md cannot be written: all the files or none', async () => {
    const w = world();
    const m = w.agent('m', { params: [TOWN], soul: '# The soul of {{town}}\n', agents: 'Rules for {{town}}.\n' });
    w.failWrites.add(workspacePath('m', 'AGENTS.md'));
    expect(await apply(w, m, { values: { town: 'Shelbyville' } })).toEqual({ ok: false, status: 500, error: 'Write failed. Nothing was changed.' });
    expect(w.files.get(workspacePath('m', 'SOUL.md'))).toBe('# The soul of {{town}}\n');
    expect(w.store.getAgent('m')!.paramValues).toBeUndefined();
  });

  it('puts a file back that was written although its write answered with a failure (HB-1083)', async () => {
    const w = world();
    const m = w.agent('m', { params: [TOWN], soul: '# The soul of {{town}}\n', agents: 'Rules for {{town}}.\n' });
    w.landsButFails.add(workspacePath('m', 'AGENTS.md'));
    expect(await apply(w, m, { values: { town: 'Shelbyville' } })).toEqual({ ok: false, status: 500, error: 'Write failed. Nothing was changed.' });
    expect(w.files.get(workspacePath('m', 'SOUL.md'))).toBe('# The soul of {{town}}\n');
    expect(w.files.get(workspacePath('m', 'AGENTS.md'))).toBe('Rules for {{town}}.\n');
    expect(w.store.getAgent('m')!.paramValues).toBeUndefined();
    // One whose answer was a failure and that did not land is not written again.
    w.failWrites.add(workspacePath('m', 'AGENTS.md'));
    expect(await apply(w, w.store.getAgent('m')!, { values: { town: 'Shelbyville' } })).toEqual({ ok: false, status: 500, error: 'Write failed. Nothing was changed.' });
    expect(w.files.get(workspacePath('m', 'AGENTS.md'))).toBe('Rules for {{town}}.\n');
  });

  it('keeps the sections Hatchabot keeps in AGENTS.md as they are now, not as the layer has them (HB-0959)', async () => {
    const w = world();
    const at = workspacePath('m', 'AGENTS.md');
    const m = w.agent('m', { params: [TOWN], soul: '# The soul of {{town}}\n',
      agents: 'Rules for {{town}}.\n\n## Google accounts\n\n- old-mailbox@example.org\n\n## Data sources\n\n- /data/recipes\n' });
    expect(await apply(w, m, { values: { town: 'Shelbyville' } })).toMatchObject({ ok: true });
    // Since then: another account attached, the folder taken away, a peer granted.
    w.files.set(at, 'Rules for Shelbyville.\n\n## Google accounts\n\n- new-mailbox@example.org\n\n## Data sources\n\n(none)\n\n## Peers\n\n- Meal Planner\n');
    expect(await apply(w, w.store.getAgent('m')!, { values: { town: 'Ogdenville' } })).toMatchObject({ ok: true });
    expect(w.files.get(at)).toBe('Rules for Ogdenville.\n\n## Google accounts\n\n- new-mailbox@example.org\n\n## Data sources\n\n(none)\n\n## Peers\n\n- Meal Planner\n');
    // The account detached: its section is gone from the file, and stays gone.
    w.files.set(at, 'Rules for Ogdenville.\n\n## Data sources\n\n(none)\n');
    expect(await apply(w, w.store.getAgent('m')!, { values: { town: 'Shelbyville' } })).toMatchObject({ ok: true });
    expect(w.files.get(at)).toBe('Rules for Shelbyville.\n\n## Data sources\n\n(none)\n');
    expect(w.store.getAgent('m')!.paramFiles!.agents).toContain('old-mailbox@example.org');
    // A section whose place the file's code fences leave unsure is refused, and nothing is written.
    w.files.set(at, 'Rules for Shelbyville.\n\n```bash\necho hi\n````\n## Data sources\n\n(none)\n');
    expect(await apply(w, w.store.getAgent('m')!, { values: { town: 'Ogdenville' } })).toEqual({ ok: false, status: 400,
      error: 'AGENTS.md has a code fence that doesn\'t close above "Data sources"; fix it, then apply the values again.' });
    expect(w.files.get(workspacePath('m', 'SOUL.md'))).toBe('# The soul of Shelbyville\n');
  });

  it('is refused at its turn when the agent stopped while it waited', async () => {
    const w = world();
    const m = w.agent('m', { params: [TOWN], soul: '# {{town}}\n' });
    const ready = w.d.values.prepare(m, { values: { town: 'Shelbyville' } });
    w.store.setAgentState('m', 'STOPPED');
    expect(ready.ok && await ready.body()).toEqual({ ok: false, status: 409, error: 'Start the agent to change its setup values.' });
  });

  it('is refused while the agent is busy with something else', async () => {
    const w = world();
    const m = w.agent('m', { params: [TOWN], soul: '# {{town}}\n' });
    const ready = w.d.values.prepare(m, { values: { town: 'Shelbyville' } });
    markBusy('m');
    try { expect(ready.ok && await ready.body()).toMatchObject({ ok: false, status: 409 }); } finally { clearBusy('m'); }
  });
});

describe('a master\'s definition pushed to its children', () => {
  it('renders each running child from the master\'s files with its own values, and says why a stopped one was not', async () => {
    const w = world();
    const m = w.agent('m', { params: [TOWN], soul: '# The soul of {{town}}\n', agents: 'Rules for {{town}}.\n' });
    w.agent('c', { parent: 'm', values: { town: 'Ogdenville' }, soul: 'old soul\n', agents: 'old rules\n' });
    w.agent('s', { parent: 'm', state: 'STOPPED' });
    const r = await w.d.push.push(m, OWNER, (id) => w.store.getAgent(id));
    expect(r).toEqual({ ok: true, body: { pushed: 1, results: expect.arrayContaining([
      { id: 'c', name: 'Agent c', ok: true },
      { id: 's', name: 'Agent s', ok: false, error: 'not running (STOPPED)' },
    ]) } });
    expect(w.files.get(workspacePath('c', 'SOUL.md'))).toBe('# The soul of Ogdenville\n');
    expect(w.files.get(workspacePath('c', 'AGENTS.md'))).toBe('Rules for Ogdenville.\n');
    const child = w.store.getAgent('c')!;
    expect(child.paramFiles).toMatchObject({ soul: '# The soul of {{town}}\n' });
    expect(child.parameters?.map((p) => p.key)).toEqual(['town']);
    expect(w.store.listSnapshots('c').map((s) => s.reason)).toEqual(['pre-params']);
    // A push takes it for the same reason, and its name is true of both.
    expect(w.store.listSnapshots('c').map((s) => s.label)).toEqual(['before its setup values or definition changed']);
    expect(w.asked).toEqual(['turn c', 'sync c']);
  });

  it('leaves a child alone that has a field the master\'s text lost, given back while it waited (a snapshot restored), and says why; one that is stopped holds nothing up (HB-2110)', async () => {
    const own = { soul: '# The soul of {{town}}\n' };
    const w: World = world(async (id) => { if (id === 'back') w.store.setAgentParamState('back', { town: 'Ogdenville' }, own); });
    w.agent('m', { params: [TOWN] });
    w.store.setAgentParamState('m', { town: 'Springfield' }, { soul: '# The kind soul of Springfield\n' }); // saved in the app, its value shown
    for (const id of ['back', 'c']) w.agent(id, { parent: 'm', soul: '# The soul of Ogdenville\n' });
    w.agent('s', { parent: 'm', state: 'STOPPED' });
    w.store.setAgentParamState('s', { town: 'Ogdenville' }, own);
    const r = await w.d.push.push(w.store.getAgent('m')!, OWNER, (id) => w.store.getAgent(id));
    expect(r).toMatchObject({ ok: true, body: { pushed: 1, results: expect.arrayContaining([
      { id: 'c', name: 'Agent c', ok: true },
      { id: 'back', name: 'Agent back', ok: false, error: expect.stringMatching(/^Agent m's SOUL\.md no longer uses \{\{town\}\} .*, which it still has: .*In Agent m, put \{\{town\}\} back/) },
      { id: 's', name: 'Agent s', ok: false, error: 'not running (STOPPED)' },
    ]) } });
    expect(w.files.get(workspacePath('back', 'SOUL.md'))).toBe('# The soul of Ogdenville\n');
    expect(w.store.listSnapshots('back')).toEqual([]);
  });

  it('words a held child’s result for its owner when the master read finishes', async () => {
    const w = world(), m = w.agent('m', { soul: 'Fixture rules' });
    w.agent('c', { parent: 'm' });
    w.store.insertOperation({ id: 'held', kind: 'move-host', agentId: 'c', params: {}, status: 'held',
      bootId: 'fixture', requestedAt: 'now', updatedAt: 'now', outcome: 'Fixture recovery.' });
    const push = (owner: string) => w.d.push.push(w.store.getAgent(m.id)!, owner, (id) => {
      const a = w.store.getAgent(id);
      return a?.ownerId === owner ? a : undefined;
    });
    const pending = push(OWNER);
    w.store.rawDb().prepare('UPDATE agents SET owner_id = ? WHERE id = ?').run('next', 'c');
    expect(await pending).toEqual({ ok: true, body: { pushed: 0, results: [{ id: 'c', name: 'Agent c', ok: false,
      error: 'Not found' }] } });
    w.store.rawDb().prepare('UPDATE agents SET owner_id = ? WHERE id = ?').run('next', 'm');
    expect(await push('next')).toEqual({ ok: true, body: { pushed: 0, results: [{ id: 'c', name: 'Agent c', ok: false,
      error: 'Fixture recovery. Choose what to do on its page first (Alerts).' }] } });
  });

  it.each(['held', 'running', 'busy', 'none'])('projects a finished child after its sibling settles (%s)', async state => {
    const pause = gate();
    const w = world(async id => { if (id === 'slow') { pause.reach(); await pause.held; } });
    const master = w.agent('m', { soul: 'Fixture rules' });
    w.agent('c', { parent: 'm', state: 'STOPPED' });
    w.agent('done', { parent: 'm' });
    w.agent('slow', { parent: 'm' });
    const push = (owner: string) => w.d.push.push(w.store.getAgent(master.id)!, owner, id => {
      const row = w.store.getAgent(id);
      return row?.ownerId === owner ? row : undefined;
    });
    const former = push(OWNER);
    await pause.reached;
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(w.asked).toContain('sync done');
    w.store.rawDb().prepare('UPDATE agents SET owner_id = ?, name = ? WHERE id = ?').run('next', 'Renamed', 'done');
    const move = w.store.rawDb().prepare('UPDATE agents SET owner_id = ? WHERE id = ?');
    move.run('next', 'c');
    const release = state === 'busy' ? markBusy('c') : undefined;
    try {
      if (state === 'held' || state === 'running') w.store.insertOperation({ id: 'move', agentId: 'c',
        kind: 'move-host', status: state, params: {}, bootId: 'fixture', requestedAt: 'now', updatedAt: 'now' });
      pause.open();
      expect(await former).toEqual({ ok: true, body: { pushed: 1, results: [
        { id: 'c', name: 'Agent c', ok: false, error: 'Not found' }, { id: 'done', name: 'Agent done', ok: false, error: 'Not found' }, { id: 'slow', name: 'Agent slow', ok: true },
      ] } });
      move.run('next', master.id);
      expect(await push('next')).toEqual({ ok: true, body: { pushed: 1, results: [
        { id: 'c', name: 'Agent c', ok: false, error: 'not running (STOPPED)' }, { id: 'done', name: 'Renamed', ok: true },
      ] } });
    } finally { pause.open(); release?.(); }
  });

  it.each(['before', 'after'])('projects the master and children from one ownership snapshot (adopt %s the master read)', async when => {
    const db = sourceDatabase(), writer = db.open();
    const w = world(undefined, db.store);
    const master = w.agent('m', { soul: 'Fixture rules' });
    w.agent('child', { parent: 'm', state: 'STOPPED' });
    const read = workState.agentOwnerId;
    const lookup = vi.spyOn(workState, 'agentOwnerId').mockImplementation((store, id) => {
      if (id === master.id && when === 'before') writer.adoptLocalOwnerData('next', OWNER);
      const owner = read(store, id);
      if (id === master.id && when === 'after') writer.adoptLocalOwnerData('next', OWNER);
      return owner;
    });
    try {
      expect(await w.d.push.push(master, OWNER, id => w.store.getAgent(id))).toEqual(when === 'before' ? { ok: false, status: 404, error: 'Not found' } : { ok: true, body: {
        pushed: 0, results: [{ id: 'child', name: 'Agent child', ok: false, error: 'not running (STOPPED)' }],
      } });
      expect(w.store.getAgent(master.id)?.ownerId).toBe('next');
    } finally { lookup.mockRestore(); }
  });

  it('refuses a master with no children of this owner, and one with nothing to push', async () => {
    const w = world();
    const m = w.agent('m', { params: [TOWN] });
    expect(await w.d.push.push(m, OWNER, (id) => w.store.getAgent(id))).toEqual({ ok: false, status: 400, error: 'This agent has no derived children.' });
    w.agent('c', { parent: 'm' });
    expect(await w.d.push.push(m, 'user-someone-else', (id) => w.store.getAgent(id))).toEqual({ ok: false, status: 400, error: 'This agent has no derived children.' });
    expect(await w.d.push.push(m, OWNER, (id) => w.store.getAgent(id))).toEqual({ ok: false, status: 400, error: 'The master has neither a SOUL.md nor an AGENTS.md to push.' });
  });

  it('puts a child\'s file back that was written although its write answered with a failure (HB-1194)', async () => {
    const w = world();
    const m = w.agent('m', { params: [TOWN], soul: '# The soul of {{town}}\n', agents: 'Rules for {{town}}.\n' });
    w.agent('c', { parent: 'm', values: { town: 'Ogdenville' }, soul: 'old soul\n', agents: 'old rules\n' });
    w.landsButFails.add(workspacePath('c', 'AGENTS.md'));
    expect(await w.d.push.push(m, OWNER, (id) => w.store.getAgent(id))).toEqual({ ok: true, body: { pushed: 0, results: [
      { id: 'c', name: 'Agent c', ok: false, error: 'write failed' },
    ] } });
    expect(w.files.get(workspacePath('c', 'SOUL.md'))).toBe('old soul\n');
    expect(w.files.get(workspacePath('c', 'AGENTS.md'))).toBe('old rules\n');
    expect(w.store.getAgent('c')!.paramFiles).toBeUndefined();
    // One whose answer was a failure and that did not land is not written again.
    let writes = 0;
    const set = w.files.set.bind(w.files);
    w.files.set = (k, v) => { if (k === workspacePath('c', 'AGENTS.md')) writes++; return set(k, v); };
    w.failWrites.add(workspacePath('c', 'AGENTS.md'));
    expect((await w.d.push.push(m, OWNER, (id) => w.store.getAgent(id))).ok).toBe(true);
    expect(w.files.get(workspacePath('c', 'SOUL.md'))).toBe('old soul\n');
    expect(w.files.get(workspacePath('c', 'AGENTS.md'))).toBe('old rules\n');
    expect(writes).toBe(0);
  });

  it.each([true, false])('names the pre-params snapshot for a file it could not put back only when one was taken (snapshot taken: %s)', async (taken) => {
    const w = world();
    const m = w.agent('m', { params: [TOWN], soul: '# The soul of {{town}}\n', agents: 'Rules for {{town}}.\n' });
    // The child had no SOUL.md, so there is nothing to put back for it once its AGENTS.md fails.
    w.agent('c', { parent: 'm', values: { town: 'Ogdenville' }, agents: 'old rules\n' });
    w.failWrites.add(workspacePath('c', 'AGENTS.md'));
    // A MEMORY.md past the snapshot limit: no snapshot can be taken before the push.
    if (!taken) w.files.set(workspacePath('c', 'MEMORY.md'), 'x'.repeat(MAX_FILE_BYTES + 1));
    const res = await w.d.push.push(m, OWNER, (id) => w.store.getAgent(id));
    expect(res).toEqual({ ok: true, body: { pushed: 0, results: [{ id: 'c', name: 'Agent c', ok: false, error: taken
      ? 'write failed, and SOUL.md could not be put back: restore the pre-params snapshot'
      : 'write failed, and SOUL.md could not be put back; no snapshot could be taken before the push (its events say why), so put it back by hand' }] } });
    expect(w.store.listSnapshots('c').filter((x) => x.reason === 'pre-params')).toHaveLength(taken ? 1 : 0);
  });

  it('a write that was never run (the machine did not answer) is not one to put back, and the push says only that it failed (HB-1194)', async () => {
    const w = world();
    const m = w.agent('m', { params: [TOWN], soul: '# The soul of {{town}}\n', agents: 'Rules for {{town}}.\n' });
    w.agent('c', { parent: 'm', values: { town: 'Ogdenville' }, soul: 'old soul\n', agents: 'old rules\n' });
    w.outOfReach.add(workspacePath('c', 'SOUL.md'));
    expect(await w.d.push.push(m, OWNER, (id) => w.store.getAgent(id))).toEqual({ ok: true, body: { pushed: 0, results: [
      { id: 'c', name: 'Agent c', ok: false, error: 'write failed' },
    ] } });
    expect(w.files.get(workspacePath('c', 'SOUL.md'))).toBe('old soul\n');
    expect(w.files.get(workspacePath('c', 'AGENTS.md'))).toBe('old rules\n');
  });

  it("carries the master's checked mark to a child, file by file, only where it names the original the child gets (HB-1948)", async () => {
    const w = world();
    w.agent('m', { params: [TOWN] });
    const layer = { soul: '# The soul of {{town}}\n', agents: 'Rules for {{town}}.\n' };
    const hashes = templateFileHashes(layer);
    // Its originals as v2.208.0 saved them: hashed, no mark.
    w.store.setAgentParamState('m', { town: 'Shelbyville' }, { ...layer, originalHashes: hashes });
    w.agent('c', { parent: 'm', values: { town: 'Ogdenville' }, soul: 'old soul\n', agents: 'old rules\n' });
    const push = async () => expect(await w.d.push.push(w.store.getAgent('m')!, OWNER, (id) => w.store.getAgent(id))).toMatchObject({ ok: true, body: { pushed: 1 } });
    const markMaster = (checked: object) => w.store.rawDb()
      .prepare(`UPDATE agents SET param_files = json_set(param_files, '$.originalHashes.checked', json(?)) WHERE id = 'm'`).run(JSON.stringify(checked));
    await push();
    expect(w.store.getAgent('c')!.templateFileHashes).toEqual({ ...hashes, checked: {} });
    // The owner looked at the master's originals (the mark their confirm writes): the next push marks the child.
    markMaster(hashes);
    await push();
    expect(w.store.getAgent('c')!.templateFileHashes).toEqual({ ...hashes, checked: hashes });
    // A mark that names other text than the master's original is not carried. (A mark the child holds for
    // the very text pushed stays, as its owner's look on the child does: taken away here, to see the master's.)
    markMaster({ soul: templateFileHashes({ soul: 'other text' }).soul, agents: hashes.agents });
    w.store.rawDb().prepare(`UPDATE agents SET param_files = json_set(param_files, '$.originalHashes.checked', json('{}')) WHERE id = 'c'`).run();
    await push();
    expect(w.store.getAgent('c')!.templateFileHashes).toEqual({ ...hashes, checked: { agents: hashes.agents } });
  });

  it("one look on the master, through its owner's confirm, then a push, marks the child (HB-1948)", async () => {
    const w = world();
    w.agent('m', { params: [TOWN] });
    const layer = { soul: '# The soul of {{town}}\n', agents: 'Rules for {{town}}.\n' };
    const hashes = templateFileHashes(layer);
    w.store.setAgentParamState('m', { town: 'Shelbyville' }, { ...layer, originalHashes: hashes });
    w.agent('c', { parent: 'm', values: { town: 'Ogdenville' }, soul: 'old soul\n', agents: 'old rules\n' });
    const shown = w.d.originals.look(w.store.getAgent('m')!).originals;
    expect(w.d.originals.confirm('m', Object.fromEntries(shown.map((o) => [o.key, o.sha256])))).toMatchObject({ ok: true });
    expect(await w.d.push.push(w.store.getAgent('m')!, OWNER, (id) => w.store.getAgent(id))).toMatchObject({ ok: true, body: { pushed: 1 } });
    expect(w.store.getAgent('c')!.templateFileHashes).toEqual({ ...hashes, checked: hashes });
    expect(w.d.originals.look(w.store.getAgent('c')!).originals.map((o) => o.state)).toEqual(['checked', 'checked']);
  });

  it("keeps a look its owner made on the child when an unchecked master pushes that very text; one of other text goes (HB-1948)", async () => {
    const w = world();
    w.agent('m', { params: [TOWN] });
    const layer = { soul: '# The soul of {{town}}\n', agents: 'Rules for {{town}}.\n' };
    const hashes = templateFileHashes(layer);
    w.store.setAgentParamState('m', { town: 'Shelbyville' }, { ...layer, originalHashes: hashes });
    w.agent('c', { parent: 'm', values: { town: 'Ogdenville' }, soul: 'old soul\n', agents: 'old rules\n' });
    const push = async () => expect(await w.d.push.push(w.store.getAgent('m')!, OWNER, (id) => w.store.getAgent(id))).toMatchObject({ ok: true, body: { pushed: 1 } });
    const states = () => w.d.originals.look(w.store.getAgent('c')!).originals.map((o) => o.state);
    await push();
    expect(states()).toEqual(['not-checked', 'not-checked']);
    // Its owner looked at the child's SOUL.md and confirmed it; the master is still not looked at.
    expect(w.d.originals.confirm('c', { soul: hashes.soul })).toMatchObject({ ok: true });
    await push();
    expect(w.store.getAgent('c')!.templateFileHashes?.checked).toEqual({ soul: hashes.soul });
    expect(states()).toEqual(['checked', 'not-checked']);
    // The master set up again with other text: the child's look was at the text before, and goes.
    const other = { soul: '# Another soul of {{town}}\n', agents: layer.agents };
    w.store.setAgentParamState('m', { town: 'Shelbyville' }, { ...other, originalHashes: templateFileHashes(other) });
    await push();
    expect(w.store.getAgent('c')!.templateFileHashes?.checked).toEqual({});
    expect(states()).toEqual(['not-checked', 'not-checked']);
  });

  it('marks a child checked from a master with no layer: its files were read just now, never through a link (HB-1948)', async () => {
    const w = world();
    const m = w.agent('m', { params: [TOWN], soul: '# The soul of {{town}}\n', agents: 'Rules for {{town}}.\n' });
    w.agent('c', { parent: 'm', values: { town: 'Ogdenville' }, soul: 'old soul\n', agents: 'old rules\n' });
    expect(await w.d.push.push(m, OWNER, (id) => w.store.getAgent(id))).toMatchObject({ ok: true, body: { pushed: 1 } });
    const hashes = templateFileHashes({ soul: '# The soul of {{town}}\n', agents: 'Rules for {{town}}.\n' });
    expect(w.store.getAgent('c')!.templateFileHashes).toEqual({ ...hashes, checked: hashes });
  });

  it('checks the master again after reading it: one the caller no longer has is refused, nothing written', async () => {
    const w = world();
    const m = w.agent('m', { params: [TOWN], soul: '# {{town}}\n' });
    w.agent('c', { parent: 'm', soul: 'old soul\n' });
    let reads = 0;
    const owned = (id: string) => (id === 'm' && ++reads > 1 ? undefined : w.store.getAgent(id));
    expect(await w.d.push.push(m, OWNER, owned)).toEqual({ ok: false, status: 400, error: 'The master changed while preparing its definition. Refresh and try again.' });
    expect(w.files.get(workspacePath('c', 'SOUL.md'))).toBe('old soul\n');
  });
});

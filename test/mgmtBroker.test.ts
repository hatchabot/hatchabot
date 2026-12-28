import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { answerText } from '../src/mgmt/answer.js';
import { agentTimeZone } from '../src/orchestrator/schedules/timezone.js';
import { Broker, type AgentSummary, type ApiClient } from '../src/mgmt/broker.js';
import { toolDef } from '../src/mgmt/tools.js';
import { FilingRefused, PendingStore, type PendingConfirm } from '../src/mgmt/pendingStore.js';
import { Store } from '../src/store/store.js';
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { registerMgmtChat } from '../src/api/ops/mgmtChat.js';
import { createMgmtCards } from '../src/orchestrator/ops/mgmtCards.js';
import { MemSecrets, as, makeWorld, seedRunningAgent } from './support/world.js';

/** A fake owner-scoped /v1 client that records the mutations it's asked to do. */
class FakeApi implements ApiClient {
  calls: string[] = [];
  constructor(private agents: AgentSummary[], private models: Record<string, string[]> = {}) {}
  async listAgents() {
    return this.agents;
  }
  async getAgent(id: string) {
    return this.agents.find((a) => a.id === id)!;
  }
  async getLogs() {
    return 'log line';
  }
  async listMembers() {
    return [];
  }
  pairing: Array<{ code: string; meta?: { firstName?: string; username?: string } }> = [];
  async listPairing() {
    return this.pairing;
  }
  async listAllPending() {
    return [];
  }
  async getPool() {
    return { availableBots: 3 };
  }
  async listEvents(agentId: string | undefined, limit: number) {
    this.calls.push(`events:${agentId ?? 'all'}:${limit}`);
    return [{ agentId: 'a1', agentName: 'Garden Advisor', at: 'now', event: 'runtime.rebuilt' }];
  }
  async getHealth(id: string) {
    this.calls.push(`health:${id}`);
    return { status: 'healthy' as const, reachable: true, telegram: { connected: true, lastError: null } };
  }
  async getUsage(id: string) {
    this.calls.push(`usage:${id}`);
    return { totalTokens: 1500, sessions: 2, byModel: [{ model: 'claude-opus-4-8', tokens: 1500 }] };
  }
  async availableModels(profileId: string) {
    return this.models[profileId] ?? [];
  }
  async startAgent(id: string) {
    this.calls.push(`start:${id}`);
  }
  async stopAgent(id: string) {
    this.calls.push(`stop:${id}`);
  }
  async rebuildAgent(id: string, _opts?: { stoppedWaits?: boolean }): Promise<unknown> {
    this.calls.push(`rebuild:${id}`);
    return undefined;
  }
  async setModel(id: string, model: string) {
    this.calls.push(`model:${id}:${model}`);
  }
  async approvePairing(id: string, code: string) {
    this.calls.push(`approve:${id}:${code}`);
  }
  async denyPairing(id: string, code: string) {
    this.calls.push(`deny:${id}:${code}`);
  }
  async removeMember(id: string, userId: string) {
    this.calls.push(`remove:${id}:${userId}`);
  }

  // ---- authoring ----
  files: Record<string, string> = { 'SOUL.md': 'old line one\nold line two' };
  /** States the freshly created agent walks through on successive getAgent
   *  polls — lets tests exercise the wait-for-RUNNING loop. */
  createdStates: string[] = ['RUNNING'];
  async listProfiles() {
    return [
      { id: 'p1', name: 'Claude Max', vendor: 'anthropic', model: 'claude-opus-4-8' },
      { id: 'p2', name: 'Spare Key', vendor: 'anthropic', model: 'claude-sonnet-5' },
    ];
  }
  async listHosts() {
    return [
      { id: 'h1', name: 'This machine', kind: 'local' },
      { id: 'h2', name: 'MacBook', kind: 'runner' },
    ];
  }
  lastCreate?: { telegram?: boolean };
  async createAgent(body: { name: string; persona?: string; aiProfileId: string; hostId: string; telegram?: boolean }) {
    this.lastCreate = body;
    this.calls.push(`create:${body.name}:${body.aiProfileId}:${body.hostId}`);
    const created: AgentSummary = {
      id: 'new1',
      name: body.name,
      slug: 'new1',
      state: this.createdStates[0] ?? 'RUNNING',
      aiProfileId: body.aiProfileId,
    };
    let poll = 0;
    this.agents = [...this.agents, created];
    const states = this.createdStates;
    this.getAgent = async (id: string) => {
      if (id !== 'new1') return this.agents.find((a) => a.id === id)!;
      poll = Math.min(poll + 1, states.length - 1);
      return { ...created, state: states[poll]! };
    };
    return created;
  }
  async getFile(_id: string, name: string) {
    return { content: this.files[name] ?? '' };
  }
  async putFile(id: string, name: string, content: string) {
    this.calls.push(`put:${id}:${name}:${content.length}`);
    this.files[name] = content;
  }
  async patchAgent(id: string, body: { persona?: string; parameters?: Array<Record<string, unknown>> }) {
    this.calls.push(`patch:${id}:${Object.keys(body).sort().join('+')}`);
  }

  // ---- images ----
  images = [{ name: 'ml-tools', tag: 'hatchabot-runtime:derived-ml-tools', status: 'ready', base: 'hatchabot-runtime:latest', pinnedBy: 2 }];
  async getRuntime() {
    return { imageVersion: '2026.8.1', npmLatest: '2026.9.0', upgradeAvailable: true };
  }
  async listImages() {
    return { base: 'hatchabot-runtime:latest', images: this.images };
  }
  async imageLog(name: string) {
    this.calls.push(`imglog:${name}`);
    return { status: 'ready', log: 'Step 1/3 …' };
  }
  async buildImage(body: { name: string; dockerfile: string; base?: string }) {
    this.calls.push(`imgbuild:${body.name}:${body.base ?? 'default'}:${body.dockerfile.length}`);
  }
  async rebuildImage(name: string, base?: string) {
    this.calls.push(`imgrebuild:${name}:${base ?? 'same'}`);
  }
  removeNote: string | undefined;
  async removeImage(name: string) {
    this.calls.push(`imgrm:${name}`);
    return this.removeNote;
  }

  // ---- base-image candidates ----
  building = false;
  baseTags = [
    { tag: 'hatchabot-runtime:latest', exists: true, isDefault: true, isLatest: true, openclawVersion: '2026.8.1', relation: 'same', derived: null, pinned: [] as Array<{ id: string; name: string }> },
    { tag: 'hatchabot-runtime:2026.9.0', exists: true, isDefault: false, isLatest: false, openclawVersion: '2026.9.0', relation: 'newer', derived: null, pinned: [] as Array<{ id: string; name: string }> },
    { tag: 'hatchabot-runtime:derived-ml-tools', exists: true, isDefault: false, isLatest: false, relation: 'derived', derived: { name: 'ml-tools' }, pinned: [] as Array<{ id: string; name: string }> },
    { tag: 'hatchabot-runtime:2026.9.9', exists: false, isDefault: false, isLatest: false, relation: 'missing', derived: null, pinned: [] as Array<{ id: string; name: string }> },
  ];
  async listBaseImages() {
    return { default: 'hatchabot-runtime:latest', defaultInfo: { openclawVersion: '2026.8.1' }, tags: this.baseTags };
  }
  async baseBuild() {
    return { running: this.building, log: 'x'.repeat(5000) };
  }
  async buildBaseCandidate(version?: string) {
    this.calls.push(`basebuild:${version}`);
  }
  async setAgentImage(id: string, image: string | null) {
    this.calls.push(`image:${id}:${image ?? 'default'}`);
  }

  // ---- one-call tools (restTools.ts) ----
  async raw(method: string, path: string, body?: unknown): Promise<unknown> {
    if (method === 'GET') {
      if (path === '/v1/ai-profiles') return [{ id: 'p1', name: 'Claude Max' }, { id: 'p2', name: 'Spare Key' }];
      if (path === '/v1/agent-classes') return { classes: [{ id: 'k1', name: 'Heavy' }] };
      if (/^\/v1\/agents\/[^/]+\/peers$/.test(path)) return { candidates: AGENTS.filter((a) => !path.includes(`/${a.id}/`) && a.id !== 'a3x').map((a) => ({ id: a.id })) };
      return { path };
    }
    this.calls.push(`${method} ${path} ${body === undefined ? '' : JSON.stringify(body)}`.trim());
    if (path.endsWith('/invites')) return { code: 'abc123', url: 'https://example.test/join/abc123' };
    return {};
  }
}

const AGENTS: AgentSummary[] = [
  { id: 'a1', name: 'Garden Advisor', slug: 'garden-advisor', state: 'RUNNING', model: 'claude-opus-4-8', aiProfileId: 'p1' },
  { id: 'a2', name: 'Market advisor', slug: 'market-advisor', state: 'STOPPED', aiProfileId: 'p1' },
  { id: 'a3', name: 'Advisor', slug: 'advisor', state: 'RUNNING', aiProfileId: 'p1' },
];

function make(opts: { rw?: boolean; now?: () => number; models?: Record<string, string[]> } = {}) {
  const api = new FakeApi(AGENTS, opts.models ?? { p1: ['claude-opus-4-8', 'claude-sonnet-5'] });
  let seq = 0;
  const pending = new PendingStore({ now: opts.now, genId: () => `c_${++seq}` });
  const broker = new Broker(api, pending, { now: opts.now, pollIntervalMs: 1, pollTimeoutMs: 2000 });
  if (opts.rw) broker.setMode(true);
  return { api, pending, broker };
}
const WHO = { ownerId: 'o', chatId: 100, fromUserId: 555 };

describe('broker read tier', () => {
  it('executes reads immediately', async () => {
    const { broker } = make();
    const res = await broker.handleTool('list_agents', {}, WHO);
    expect(res.ok).toBe(true);
    expect((res as any).data).toHaveLength(3);
  });

  it('rejects an unknown tool as FORBIDDEN, never runs it', async () => {
    const { broker } = make({ rw: true });
    const res = await broker.handleTool('delete_agent', { agent: 'a1' }, WHO);
    expect(res).toMatchObject({ ok: false, error: { code: 'FORBIDDEN_TOOL' } });
  });

  it('list_events reads the fleet timeline, unfiltered', async () => {
    const { broker, api } = make();
    const res = await broker.handleTool('list_events', {}, WHO);
    expect(res.ok).toBe(true);
    expect((res as any).data).toHaveLength(1);
    expect(api.calls).toContain('events:all:20');
  });

  it('list_events resolves and filters to one agent', async () => {
    const { broker, api } = make();
    const res = await broker.handleTool('list_events', { agent: 'Garden Advisor', limit: 5 }, WHO);
    expect(res.ok).toBe(true);
    expect(api.calls).toContain('events:a1:5');
  });

  it('get_health / get_usage are read-tier and resolve the agent', async () => {
    const { broker, api } = make();
    const h = await broker.handleTool('get_health', { agent: 'Garden Advisor' }, WHO);
    expect(h.ok).toBe(true);
    expect((h as any).data.status).toBe('healthy');
    expect(api.calls).toContain('health:a1');
    const u = await broker.handleTool('get_usage', { agent: 'a1' }, WHO);
    expect(u.ok).toBe(true);
    expect((u as any).data.totalTokens).toBe(1500);
    expect(api.calls).toContain('usage:a1');
  });
});

describe('broker resolution (owner-scoped)', () => {
  it('resolves by id, slug, and unique name', async () => {
    const { broker } = make();
    for (const ref of ['a1', 'garden-advisor', 'Garden Advisor']) {
      const r = await broker.handleTool('get_agent', { agent: ref }, WHO);
      expect((r as any).data.id).toBe('a1');
    }
  });

  it('refuses an ambiguous reference rather than guessing', async () => {
    const { broker } = make({ rw: true });
    // "advisor" substring-matches all three; exact-name matches one (a3) — exact wins.
    const exact = await broker.handleTool('get_agent', { agent: 'Advisor' }, WHO);
    expect((exact as any).data.id).toBe('a3');
    // A substring with no exact match and >1 hit must be AMBIGUOUS.
    const amb = await broker.handleTool('stop_agent', { agent: 'advis' }, WHO);
    expect(amb).toMatchObject({ ok: false, error: { code: 'AMBIGUOUS' } });
  });

  it('refuses a word that is one agent\'s slug and what another is called now, naming both (HB-2185)', async () => {
    const agents = [{ ...AGENTS[0]!, name: 'Cooking', slug: 'kitchen' }, { ...AGENTS[1]!, name: 'Kitchen', slug: 'pantry' }];
    const api = new FakeApi(agents, { p1: [] });
    const broker = new Broker(api, new PendingStore());
    broker.setMode(true);
    expect(await broker.handleTool('stop_agent', { agent: 'kitchen' }, WHO)).toMatchObject({
      ok: false, error: { code: 'AMBIGUOUS', message: `2 agents go by "kitchen": Cooking (${agents[0]!.id}), Kitchen (${agents[1]!.id}). Use an id.` },
    });
    expect((await broker.handleTool('get_agent', { agent: 'Kitchen' }, WHO) as any).data.id).toBe(agents[1]!.id);
    expect((await broker.handleTool('get_agent', { agent: 'pantry' }, WHO) as any).data.id).toBe(agents[1]!.id);
  });

  it('NOT_FOUND for a reference that matches nothing', async () => {
    const { broker } = make();
    const r = await broker.handleTool('get_agent', { agent: 'nope' }, WHO);
    expect(r).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  });
});

describe('broker mutate tier — propose, never act', () => {
  it('blocks mutations in read-only mode', async () => {
    const { broker, api } = make();
    const r = await broker.handleTool('stop_agent', { agent: 'a1' }, WHO);
    expect(r).toMatchObject({ ok: false, error: { code: 'READ_ONLY_MODE' } });
    expect(api.calls).toEqual([]);
  });

  it('returns a pending confirmation and does NOT call the API', async () => {
    const { broker, api } = make({ rw: true });
    const r = await broker.handleTool('stop_agent', { agent: 'a1' }, WHO);
    expect(r).toMatchObject({ ok: true, pending: { confirmId: 'c_1' } });
    expect(api.calls).toEqual([]); // nothing happened yet
  });

  it('executes only on confirm', async () => {
    const { broker, api } = make({ rw: true });
    await broker.handleTool('stop_agent', { agent: 'a1' }, WHO);
    const out = await broker.confirm('c_1', 'confirm', { fromUserId: 555, chatId: 100 });
    expect(out.ok).toBe(true);
    expect(api.calls).toEqual(['stop:a1']);
  });

  it('cancel does not act', async () => {
    const { broker, api } = make({ rw: true });
    await broker.handleTool('rebuild_agent', { agent: 'a1' }, WHO);
    const out = await broker.confirm('c_1', 'cancel', { fromUserId: 555, chatId: 100 });
    expect(out.ok).toBe(true);
    expect(api.calls).toEqual([]);
  });

  it('a confirmed rebuild follows its operation: done says rebuilt, a failed one says Failed (#127)', async () => {
    for (const [end, said] of [
      [{ status: 'succeeded', outcome: 'Rebuilt.' }, /^✅ .*\nRebuilt\.$/s],
      [{ status: 'failed', outcome: 'The new container did not become healthy.' }, /^⚠ Failed — .*: The new container did not become healthy\.$/s],
    ] as const) {
      const { broker, api } = make({ rw: true });
      const polled: string[] = [];
      (api as any).rebuildAgent = async (id: string) => { api.calls.push(`rebuild:${id}`); return { rebuilding: true, operation: { id: 'op_r', status: 'queued' } }; };
      const raw = api.raw.bind(api);
      (api as any).raw = async (method: string, path: string, body?: unknown) => {
        if (method === 'GET' && path === '/v1/operations/op_r') { polled.push(path); return polled.length < 2 ? { id: 'op_r', status: 'running' } : { id: 'op_r', ...end }; }
        return raw(method, path, body);
      };
      await broker.handleTool('rebuild_agent', { agent: 'a1' }, WHO);
      const out = await broker.confirm('c_1', 'confirm', { fromUserId: 555, chatId: 100 });
      expect(out.ok && out.text).toMatch(said);
      expect(polled).toHaveLength(2);
    }
  });

  it('a long change whose operation failed is not shown as done (#150)', async () => {
    const { broker, api } = make({ rw: true });
    const raw = api.raw.bind(api);
    (api as any).raw = async (method: string, path: string, body?: unknown) => {
      if (method === 'POST' && path.endsWith('/archive')) return { operation: { id: 'op_a', status: 'running' } };
      if (method === 'GET' && path === '/v1/operations/op_a') return { id: 'op_a', status: 'failed', outcome: "Couldn't confirm its runtime stopped, so its bot was not given up." };
      return raw(method, path, body);
    };
    await broker.handleTool('archive_agent', { agent: 'a1' }, WHO);
    const out = await broker.confirm('c_1', 'confirm', { fromUserId: 555, chatId: 100 });
    expect(out.ok && out.text).toMatch(/^⚠ Failed — .*its bot was not given up\.$/s);
  });

  it('validates set_model against the source menu BEFORE proposing', async () => {
    const { broker, pending } = make({ rw: true });
    const bad = await broker.handleTool('set_model', { agent: 'a1', model: 'claude-fable-5' }, WHO);
    expect(bad).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(pending.peek('c_1')).toBeUndefined(); // no confirmation was created
    const good = await broker.handleTool('set_model', { agent: 'a1', model: 'claude-sonnet-5' }, WHO);
    expect((good as any).pending).toBeTruthy();
  });
});

describe('authoring tools — the full spec rides the confirmation', () => {
  const FIELDS = [
    { key: 'risk_tolerance', label: 'Risk tolerance', type: 'choice', options: ['low', 'high'] },
    { key: 'enable_leaps', label: 'Enable LEAPS', type: 'boolean', default: 'false' },
  ];

  it('create_agent is read-only-gated like every mutate', async () => {
    const { broker, api } = make();
    const r = await broker.handleTool('create_agent', { name: 'X', soul: 's' }, WHO);
    expect(r).toMatchObject({ ok: false, error: { code: 'READ_ONLY_MODE' } });
    expect(api.calls).toEqual([]);
  });

  it('proposes with a spec card (name, placement, fields) and a long TTL — nothing created yet', async () => {
    const { broker, api, pending } = make({ rw: true });
    const r = await broker.handleTool(
      'create_agent',
      { name: 'Portfolio Coach', persona: 'Markets copilot', soul: 'You are {{risk_tolerance}}.\nLine 2.', fields: FIELDS },
      WHO,
    );
    expect(r.ok).toBe(true);
    const summary = (r as any).pending.summary as string;
    expect(summary).toContain('Create agent "Portfolio Coach"');
    expect(summary).toContain('Claude Max'); // broker-chosen placement is on the card
    expect(summary).toContain('risk_tolerance, enable_leaps');
    expect(summary).toContain('SOUL.md'); // preview present
    expect(api.calls).toEqual([]); // proposal only
    const rec = pending.peek('c_1')!;
    expect(rec.expiresAtMs - rec.createdAtMs).toBe(600_000); // authoring TTL, not 120s
    expect(rec.resolved.spec?.hostId).toBe('h1'); // local host, never the runner
  });

  it('refuses a name clash and bad fields BEFORE showing a card', async () => {
    const { broker, pending } = make({ rw: true });
    const clash = await broker.handleTool('create_agent', { name: 'garden advisor', soul: 's' }, WHO);
    expect(clash).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    const badKey = await broker.handleTool(
      'create_agent',
      { name: 'Fresh', soul: 's', fields: [{ key: 'Bad-Key', label: 'x', type: 'text' }] },
      WHO,
    );
    expect(badKey).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    const dupKeys = await broker.handleTool(
      'create_agent',
      { name: 'Fresh', soul: 's', fields: [FIELDS[0], FIELDS[0]] },
      WHO,
    );
    expect(dupKeys).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(pending.peek('c_1')).toBeUndefined();
  });

  it('confirm creates, waits for RUNNING, then writes files and declares fields', async () => {
    const { broker, api } = make({ rw: true });
    api.createdStates = ['PROVISIONING', 'PROVISIONING', 'RUNNING'];
    await broker.handleTool(
      'create_agent',
      { name: 'Fresh', soul: 'soul body', agents_md: 'playbook', fields: FIELDS },
      WHO,
    );
    const out = await broker.confirm('c_1', 'confirm', { fromUserId: 555, chatId: 100 });
    expect(out.ok).toBe(true);
    expect((out as any).text).toContain('✅');
    expect(api.calls).toEqual([
      'create:Fresh:p1:h1',
      'put:new1:SOUL.md:9',
      'put:new1:AGENTS.md:8',
      'patch:new1:parameters',
    ]);
    // Like the New agent form: no Telegram bot unless the owner adds one (HB-0534).
    expect(api.lastCreate?.telegram).toBe(false);
  });

  it('a FAILED provision surfaces as a failure, not silence', async () => {
    const { broker, api } = make({ rw: true });
    api.createdStates = ['PROVISIONING', 'FAILED'];
    await broker.handleTool('create_agent', { name: 'Fresh', soul: 's' }, WHO);
    const out = await broker.confirm('c_1', 'confirm', { fromUserId: 555, chatId: 100 });
    expect(out.ok).toBe(true);
    expect((out as any).text).toContain('⚠ Failed');
    expect(api.calls.some((c) => c.startsWith('put:'))).toBe(false); // no files onto a failed agent
  });

  it('update_definition shows a diff stat and rejects an empty change', async () => {
    const { broker, api } = make({ rw: true });
    const empty = await broker.handleTool('update_definition', { agent: 'a1' }, WHO);
    expect(empty).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    const r = await broker.handleTool(
      'update_definition',
      { agent: 'a1', soul: 'old line one\nnew line two\nnew line three' },
      WHO,
    );
    const summary = (r as any).pending.summary as string;
    expect(summary).toContain('Update definition of "Garden Advisor"');
    expect(summary).toContain('2 → 3 lines'); // measured against the LIVE file
    expect(api.calls).toEqual([]);
    const out = await broker.confirm('c_1', 'confirm', { fromUserId: 555, chatId: 100 });
    expect(out.ok).toBe(true);
    expect(api.calls).toEqual(['put:a1:SOUL.md:40']);
  });

  it('update_definition patches persona and fields through the agent PATCH', async () => {
    const { broker, api } = make({ rw: true });
    await broker.handleTool(
      'update_definition',
      { agent: 'a1', persona: 'sharper one-liner', fields: FIELDS },
      WHO,
    );
    await broker.confirm('c_1', 'confirm', { fromUserId: 555, chatId: 100 });
    expect(api.calls).toEqual(['patch:a1:parameters+persona']);
  });
});

describe('authoring hardening (audit 2026-09-03)', () => {
  it('update_definition refuses empty-string files (an empty soul would zero-byte SOUL.md)', async () => {
    const { broker, api } = make({ rw: true });
    const r = await broker.handleTool('update_definition', { agent: 'a1', soul: '   ' }, WHO);
    expect(r).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(api.calls).toEqual([]);
  });

  it('option-less choice fields are refused by the real schema at propose time', async () => {
    const { broker } = make({ rw: true });
    const r = await broker.handleTool(
      'create_agent',
      { name: 'Fresh', soul: 's {{pick}}', fields: [{ key: 'pick', label: 'Pick', type: 'choice' }] },
      WHO,
    );
    expect(r).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect((r as any).error.message).toMatch(/option/);
  });

});

describe('image tools', () => {
  it('runtime + image list + build log are read-tier', async () => {
    const { broker, api } = make();
    expect(((await broker.handleTool('get_runtime', {}, WHO)) as any).data.upgradeAvailable).toBe(true);
    expect(((await broker.handleTool('list_images', {}, WHO)) as any).data.images).toHaveLength(1);
    await broker.handleTool('get_image_log', { name: 'ml-tools' }, WHO);
    expect(api.calls).toEqual(['imglog:ml-tools']);
  });

  it('build_image shows the Dockerfile on the card, refuses a name that exists, executes on confirm', async () => {
    const { broker, api, pending } = make({ rw: true });
    const dup = await broker.handleTool('build_image', { name: 'ml-tools', dockerfile: 'RUN apt-get install -y ffmpeg' }, WHO);
    expect(dup).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    const r = await broker.handleTool('build_image', { name: 'av-tools', dockerfile: 'RUN apt-get install -y ffmpeg' }, WHO);
    const summary = (r as any).pending.summary as string;
    expect(summary).toContain('Build derived image "av-tools"');
    expect(summary).toContain('apt-get install -y ffmpeg'); // the snippet IS the review
    const rec = pending.peek((r as any).pending.confirmId)!;
    expect(rec.expiresAtMs - rec.createdAtMs).toBe(600_000); // reading a Dockerfile, not a verb
    await broker.confirm(rec.id, 'confirm', { fromUserId: 555, chatId: 100 });
    expect(api.calls).toEqual(['imgbuild:av-tools:default:29']);
  });

  it('remove_image refuses a pinned image BEFORE any card; rebuild targets must exist', async () => {
    const { broker, api } = make({ rw: true });
    const pinned = await broker.handleTool('remove_image', { name: 'ml-tools' }, WHO);
    expect(pinned).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect((pinned as any).error.message).toContain('pinned by 2');
    const ghost = await broker.handleTool('rebuild_image', { name: 'nope' }, WHO);
    expect(ghost).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    api.images[0]!.pinnedBy = 0;
    await broker.handleTool('remove_image', { name: 'ml-tools' }, WHO);
    await broker.confirm('c_1', 'confirm', { fromUserId: 555, chatId: 100 });
    expect(api.calls).toEqual(['imgrm:ml-tools']);
  });

  it('rebuild_image can move onto a new base', async () => {
    const { broker, api } = make({ rw: true });
    await broker.handleTool('rebuild_image', { name: 'ml-tools', base: 'hatchabot-runtime:2026.9.0' }, WHO);
    await broker.confirm('c_1', 'confirm', { fromUserId: 555, chatId: 100 });
    expect(api.calls).toEqual(['imgrebuild:ml-tools:hatchabot-runtime:2026.9.0']);
  });
});

describe('broker limits (audit 2026-09-03 coverage)', () => {
  it('the mutate rate gate trips past the window cap', async () => {
    const api = new FakeApi(AGENTS, { p1: [] });
    let seq = 0;
    const pending = new PendingStore({ genId: () => `c_${++seq}` });
    const broker = new Broker(api, pending, { mutateLimit: 2, mutateWindowMs: 60_000 });
    broker.setMode(true);
    expect((await broker.handleTool('stop_agent', { agent: 'a1' }, WHO)).ok).toBe(true);
    expect((await broker.handleTool('stop_agent', { agent: 'a1' }, WHO)).ok).toBe(true);
    const third = await broker.handleTool('stop_agent', { agent: 'a1' }, WHO);
    expect(third).toMatchObject({ ok: false, error: { code: 'RATE_LIMITED' } });
  });

  it('a filing turned away by the open-card limit says so, and leaves the change slots as they were (HB-0942 review)', async () => {
    const api = new FakeApi(AGENTS, { p1: [] });
    let seq = 0;
    const pending = new PendingStore({ genId: () => `c_${++seq}` });
    let full = true;
    const FULL = 'There are already 20 proposals waiting for the owner. Ask them to confirm or cancel some first.';
    const broker = new Broker(api, pending, { mutateLimit: 2, mutateWindowMs: 60_000, admit: () => (full ? FULL : undefined) });
    broker.setMode(true);
    for (let i = 0; i < 3; i++) {
      expect(await broker.handleTool('stop_agent', { agent: 'a1' }, WHO)).toEqual({ ok: false, tool: 'stop_agent', error: { code: 'TOO_MANY_OPEN', message: FULL } });
    }
    expect([seq, pending.peek('c_1')]).toEqual([0, undefined]); // no card was filed
    // Room again: both of the window's slots are still there.
    full = false;
    expect((await broker.handleTool('stop_agent', { agent: 'a1' }, WHO)).ok).toBe(true);
    expect((await broker.handleTool('stop_agent', { agent: 'a1' }, WHO)).ok).toBe(true);
    expect(await broker.handleTool('stop_agent', { agent: 'a1' }, WHO)).toMatchObject({ ok: false, error: { code: 'RATE_LIMITED' } });
  });

  it('a filing the store refuses in its own statement (another process filed one after admit counted) is turned away in the door\'s words even when admit, asked again, would find room, files nothing and leaves the change slots as they were (HB-1762)', async () => {
    const api = new FakeApi(AGENTS, { p1: [] });
    let seq = 0;
    let room = false;
    const admitted: string[] = [];
    const kept = new Map<string, PendingConfirm>();
    const backing = {
      get: (id: string) => kept.get(id),
      put: (rec: PendingConfirm) => { kept.set(rec.id, rec); },
      // The store's count, in the insert: full once the other process's card is in.
      file: (rec: PendingConfirm) => { if (!room) return false; kept.set(rec.id, rec); return true; },
      resolve: () => true,
      sweep: () => 0,
    };
    const pending = new PendingStore({ genId: () => `c_${++seq}`, backing });
    const FULL = 'There are already 20 proposals waiting for the owner. Ask them to confirm or cancel some first.';
    // admit always finds room: the other process's card was answered before it could be asked again.
    const broker = new Broker(api, pending, { mutateLimit: 2, mutateWindowMs: 60_000, admit: () => { admitted.push('asked'); return undefined; }, full: FULL });
    broker.setMode(true);
    expect(await broker.handleTool('stop_agent', { agent: 'a1' }, WHO)).toEqual({ ok: false, tool: 'stop_agent', error: { code: 'TOO_MANY_OPEN', message: FULL } });
    expect([kept.size, admitted.length]).toEqual([0, 1]); // asked once, before the filing; never again
    // Without the door's words, the broker's own in the same phrasing: never the error's.
    const plain = new Broker(api, new PendingStore({ backing }), {});
    plain.setMode(true);
    const said = await plain.handleTool('stop_agent', { agent: 'a1' }, WHO);
    expect(said).toEqual({ ok: false, tool: 'stop_agent', error: { code: 'TOO_MANY_OPEN', message: 'There are already too many proposals waiting for the owner. Ask them to confirm or cancel some first.' } });
    expect(JSON.stringify(said)).not.toContain(new FilingRefused().message);
    // Room again: both of the window's slots are still there.
    room = true;
    expect((await broker.handleTool('stop_agent', { agent: 'a1' }, WHO)).ok).toBe(true);
    expect((await broker.handleTool('stop_agent', { agent: 'a1' }, WHO)).ok).toBe(true);
    expect(await broker.handleTool('stop_agent', { agent: 'a1' }, WHO)).toMatchObject({ ok: false, error: { code: 'RATE_LIMITED' } });
    expect(kept.size).toBe(2);
  });

  it('a create that never reaches RUNNING times out with a next step, and writes nothing', async () => {
    const api = new FakeApi(AGENTS, { p1: [] });
    let seq = 0;
    const pending = new PendingStore({ genId: () => `c_${++seq}` });
    // real clock, tiny budget: the deadline branch is the thing under test
    const broker = new Broker(api, pending, { pollIntervalMs: 1, pollTimeoutMs: 25 });
    broker.setMode(true);
    api.createdStates = ['PROVISIONING']; // stuck forever (e.g. pool empty, parked on bot_token)
    await broker.handleTool('create_agent', { name: 'Fresh', soul: 's' }, WHO);
    const out = await broker.confirm('c_1', 'confirm', { fromUserId: 555, chatId: 100 });
    expect(out.ok).toBe(true);
    expect((out as any).text).toContain('⚠ Failed');
    expect((out as any).text).toContain('still provisioning');
    expect(api.calls.some((c) => c.startsWith('put:'))).toBe(false);
  });
});

describe('confirm token — single-use, TTL, user-bound', () => {
  it('is single-use: a replayed confirm no-ops', async () => {
    const { broker, api } = make({ rw: true });
    await broker.handleTool('stop_agent', { agent: 'a1' }, WHO);
    await broker.confirm('c_1', 'confirm', { fromUserId: 555, chatId: 100 });
    const again = await broker.confirm('c_1', 'confirm', { fromUserId: 555, chatId: 100 });
    expect(again).toMatchObject({ ok: false, reason: 'already' });
    expect(api.calls).toEqual(['stop:a1']); // exactly once
  });

  it('expires after its TTL', async () => {
    let t = 1_000;
    const { broker } = make({ rw: true, now: () => t });
    await broker.handleTool('stop_agent', { agent: 'a1' }, WHO);
    t += 200_000; // past the 120s TTL
    const out = await broker.confirm('c_1', 'confirm', { fromUserId: 555, chatId: 100 });
    expect(out).toMatchObject({ ok: false, reason: 'expired' });
  });

  it('rejects a confirm from a different user or chat', async () => {
    const { broker, api } = make({ rw: true });
    await broker.handleTool('stop_agent', { agent: 'a1' }, WHO);
    const wrongUser = await broker.confirm('c_1', 'confirm', { fromUserId: 999, chatId: 100 });
    expect(wrongUser).toMatchObject({ ok: false, reason: 'not_yours' });
    const wrongChat = await broker.confirm('c_1', 'confirm', { fromUserId: 555, chatId: 200 });
    expect(wrongChat).toMatchObject({ ok: false, reason: 'not_yours' });
    expect(api.calls).toEqual([]);
  });
});

// ---- bot dispatch (transport-agnostic) ----

describe('broker.approveJoin (one-tap approval push)', () => {
  it('approves directly, bypassing propose→confirm and read-write mode', async () => {
    const { broker, api } = make(); // read-only by default
    const out = await broker.approveJoin('a1', 'AB12CD', WHO);
    expect(out).toEqual({ ok: true });
    expect(api.calls).toEqual(['approve:a1:AB12CD']);
  });

  it('refuses while paused, and refuses an invalid code', async () => {
    const { broker, api } = make();
    broker.pause();
    expect(await broker.approveJoin('a1', 'AB12CD', WHO)).toMatchObject({ ok: false });
    broker.resume();
    expect(await broker.approveJoin('a1', 'bad code!', WHO)).toMatchObject({ ok: false });
    expect(api.calls).toEqual([]); // neither reached the API
  });

  it('denyJoin turns the request away, under the same gates', async () => {
    const { broker, api } = make(); // read-only: still allowed, it's per-person
    expect(await broker.denyJoin('a1', 'AB12CD', WHO)).toEqual({ ok: true });
    expect(api.calls).toEqual(['deny:a1:AB12CD']);
    broker.pause();
    expect(await broker.denyJoin('a1', 'AB12CD', WHO)).toMatchObject({ ok: false });
    expect(api.calls).toHaveLength(1); // the paused one never reached the API
  });
});

describe('base-image candidates from chat — candidate first, promote stays in the app', () => {
  it('build_base_candidate defaults to the newest version, and only runs on confirm', async () => {
    const { broker, api } = make({ rw: true });
    const r = await broker.handleTool('build_base_candidate', {}, WHO);
    expect(r).toMatchObject({ ok: true, pending: { confirmId: 'c_1' } });
    expect(api.calls).toEqual([]);
    expect((r as any).pending.summary).toMatch(/CANDIDATE for OpenClaw 2026\.9\.0/);
    expect((r as any).pending.summary).toMatch(/Promote in the web app/);
    await broker.confirm('c_1', 'confirm', { fromUserId: 555, chatId: 100 });
    expect(api.calls).toEqual(['basebuild:2026.9.0']);
  });

  it('refuses while a build is running, and refuses :latest / derived / junk versions', async () => {
    const { broker, api } = make({ rw: true });
    for (const version of ['latest', 'derived-x', 'a b', 'nightly', '2026.8', '2026.8.1000']) {
      const r = await broker.handleTool('build_base_candidate', { version }, WHO);
      expect(r).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
    const prefixed = await broker.handleTool('build_base_candidate', { version: 'v2026.8.0-1' }, WHO);
    expect(prefixed).toMatchObject({ ok: true, pending: { summary: expect.stringContaining('OpenClaw 2026.8.0-1') } });
    await broker.confirm('c_1', 'confirm', { fromUserId: 555, chatId: 100 });
    expect(api.calls).toEqual(['basebuild:2026.8.0-1']);
    api.building = true;
    const r = await broker.handleTool('build_base_candidate', { version: '2026.9.1' }, WHO);
    expect(r).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('try_base_candidate pins ONE agent and rebuilds it — only for a built, non-default, non-derived tag', async () => {
    const { broker, api } = make({ rw: true });
    for (const tag of ['hatchabot-runtime:latest', 'hatchabot-runtime:derived-ml-tools', 'hatchabot-runtime:2026.9.9', 'nope']) {
      const bad = await broker.handleTool('try_base_candidate', { agent: 'a1', tag }, WHO);
      expect(bad.ok).toBe(false);
    }
    const r = await broker.handleTool('try_base_candidate', { agent: 'Garden Advisor', tag: 'hatchabot-runtime:2026.9.0' }, WHO);
    expect(r.ok).toBe(true);
    expect(api.calls).toEqual([]);
    await broker.confirm((r as any).pending.confirmId, 'confirm', { fromUserId: 555, chatId: 100 });
    expect(api.calls).toEqual(['image:a1:hatchabot-runtime:2026.9.0', 'rebuild:a1']);
  });

  it('end_base_trial unpins and rebuilds; refuses an agent that is not on trial', async () => {
    const { broker, api } = make({ rw: true });
    const not = await broker.handleTool('end_base_trial', { agent: 'a1' }, WHO);
    expect(not).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    api.baseTags[1]!.pinned.push({ id: 'a1', name: 'Garden Advisor' });
    const r = await broker.handleTool('end_base_trial', { agent: 'a1' }, WHO);
    await broker.confirm((r as any).pending.confirmId, 'confirm', { fromUserId: 555, chatId: 100 });
    expect(api.calls).toEqual(['image:a1:default', 'rebuild:a1']);
  });

  /** A broker on a fleet of its own, whose agents' states a test may change between a card and its confirm. */
  const fleetOfItsOwn = () => {
    const agents = AGENTS.map((a) => ({ ...a }));
    const api = new FakeApi(agents);
    let seq = 0;
    const broker = new Broker(api, new PendingStore({ genId: () => `c_${++seq}` }), { pollIntervalMs: 1, pollTimeoutMs: 2000 });
    broker.setMode(true);
    const state = (id: string, to: string) => { agents.find((a) => a.id === id)!.state = to; };
    return { api, broker, state };
  };
  const BY = { fromUserId: 555, chatId: 100 };

  it("the try and end-trial cards hold whatever the agent's state when confirmed, and the answer says what its rebuild did (HB-0515)", async () => {
    const { api, broker, state } = fleetOfItsOwn();
    // As the server answers a rebuild asked with stoppedWaits: a running agent rebuilds, a stopped one waits for its next start.
    const rebuild = vi.spyOn(api, 'rebuildAgent').mockImplementation(async (id) =>
      (await api.listAgents()).find((a) => a.id === id)?.state === 'RUNNING' ? { rebuilding: true } : { atNextStart: true });
    const tag = 'hatchabot-runtime:2026.9.0';
    // Another agent is already trying it: every other agent keeps its current image, which is not the default for that one.
    api.baseTags[1]!.pinned.push({ id: 'a3', name: 'Advisor' });
    const tried = await broker.handleTool('try_base_candidate', { agent: 'a2', tag }, WHO);
    const tryCard = (tried as any).pending.summary as string;
    expect(tryCard).toBe(`🧪 Try ${tag} (OpenClaw 2026.9.0) on "Market advisor"\nPins this one agent to the candidate. If it is running when you confirm, it rebuilds then (memory kept; briefly offline); if it is stopped or asleep, it stays that way and moves onto it when it next starts. Every other agent keeps its current image. Undo with end_base_trial.`);
    // Filed while it was stopped, confirmed after it was started.
    state('a2', 'RUNNING');
    const triedDone = await broker.confirm((tried as any).pending.confirmId, 'confirm', BY);
    expect(rebuild).toHaveBeenLastCalledWith('a2', { stoppedWaits: true });
    expect(triedDone).toMatchObject({ ok: true, done: true, text: `✅ ${tryCard}` });

    api.baseTags[1]!.pinned.push({ id: 'a1', name: 'Garden Advisor' });
    const ended = await broker.handleTool('end_base_trial', { agent: 'a1' }, WHO);
    const endCard = (ended as any).pending.summary as string;
    expect(endCard).toBe(`↩ End the trial on "Garden Advisor": unpin it from ${tag}. If it is running when you confirm, it rebuilds onto the fleet default then (memory kept; briefly offline); if it is stopped or asleep, it stays that way and moves onto the fleet default when it next starts.`);
    // Filed while it ran, confirmed after it was stopped: the answer is the rebuild's, not a promise of the card's.
    state('a1', 'STOPPED');
    const endedDone = await broker.confirm((ended as any).pending.confirmId, 'confirm', BY);
    expect(rebuild).toHaveBeenLastCalledWith('a1', { stoppedWaits: true });
    expect(endedDone).toMatchObject({ ok: true, done: true, text: `✅ ${endCard}\nIt is not running, so it stays that way: this applies when it next starts.` });
    expect(api.calls).toEqual([`image:a2:${tag}`, 'image:a1:default']);
  });

  it('neither is offered for an agent whose rebuild would be refused: failed, provisioning or rebuilding (HB-0515 review)', async () => {
    const { api, broker, state } = fleetOfItsOwn();
    const tag = 'hatchabot-runtime:2026.9.0';
    state('a1', 'FAILED');
    state('a3', 'REBUILDING');
    api.baseTags[1]!.pinned.push({ id: 'a3', name: 'Advisor' });
    expect(await broker.handleTool('try_base_candidate', { agent: 'a1', tag }, WHO)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT',
      message: '"Garden Advisor" is failed: only a running or stopped agent can try a candidate, since it is rebuilt or takes the image at its next start. Once it is running or stopped, ask again.' } });
    expect(await broker.handleTool('end_base_trial', { agent: 'a3' }, WHO)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', message: expect.stringContaining('"Advisor" is rebuilding: only a running or stopped agent can end its trial here') } });
    state('a1', 'PROVISIONING');
    expect(await broker.handleTool('try_base_candidate', { agent: 'a1', tag }, WHO)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(api.calls).toEqual([]);
  });

  it('a card filed while the agent ran or was stopped, confirmed after it failed or began a rebuild, changes nothing (release review of wave 4)', async () => {
    const { api, broker, state } = fleetOfItsOwn();
    const rebuild = vi.spyOn(api, 'rebuildAgent');
    const tag = 'hatchabot-runtime:2026.9.0';
    const tried = await broker.handleTool('try_base_candidate', { agent: 'a2', tag }, WHO);
    state('a2', 'FAILED');
    expect(await broker.confirm((tried as any).pending.confirmId, 'confirm', BY)).toMatchObject({ ok: true, done: true,
      text: expect.stringContaining('"Market advisor" is failed now, so nothing was changed: only a running or stopped agent can try a candidate.') });
    api.baseTags[1]!.pinned.push({ id: 'a1', name: 'Garden Advisor' });
    const ended = await broker.handleTool('end_base_trial', { agent: 'a1' }, WHO);
    state('a1', 'REBUILDING');
    expect(await broker.confirm((ended as any).pending.confirmId, 'confirm', BY)).toMatchObject({ ok: true, done: true,
      text: expect.stringContaining('"Garden Advisor" is rebuilding now, so nothing was changed') });
    expect(api.calls).toEqual([]);
    expect(rebuild).not.toHaveBeenCalled();
  });

  it('end_base_trial refuses the Hatchabot agent through the real HTTP client, which keeps `ops` (B006)', async () => {
    const { HttpApiClient } = await import('../src/mgmt/apiClient.js');
    const asked: string[] = [];
    const api = new HttpApiClient(async (method, path) => {
      asked.push(`${method} ${path}`);
      if (path === '/v1/agents') {
        return [{ id: 'm1', name: 'Hatchabot', slug: 'hatchabot', state: 'RUNNING', aiProfileId: 'p1', ops: true, image: 'hatchabot-runtime:2026.9.0' }];
      }
      if (path === '/v1/runtime/images') {
        return { default: 'hatchabot-runtime:latest', tags: [
          { tag: 'hatchabot-runtime:latest', exists: true, isDefault: true, isLatest: true, derived: null, pinned: [] },
          { tag: 'hatchabot-runtime:2026.9.0', exists: true, isDefault: false, isLatest: false, derived: null, pinned: [{ id: 'm1', name: 'Hatchabot' }] },
        ] };
      }
      throw new Error(`not expected: ${method} ${path}`);
    });
    expect(await api.listAgents()).toEqual([{ id: 'm1', name: 'Hatchabot', slug: 'hatchabot', state: 'RUNNING', model: undefined, aiProfileId: 'p1', ops: true }]);
    const broker = new Broker(api, new PendingStore(), { pollIntervalMs: 1, pollTimeoutMs: 2000 });
    broker.setMode(true);
    const r = await broker.handleTool('end_base_trial', { agent: 'm1' }, WHO);
    expect(r).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', message: expect.stringContaining('keeps its own image on purpose') } });
    expect(asked.filter((a) => a.startsWith('PUT') || a.startsWith('POST'))).toEqual([]);
  });

  it('there is no promote tool at all', async () => {
    const { MANIFEST } = await import('../src/mgmt/tools.js');
    expect(MANIFEST.map((t) => t.name).filter((n) => /promote/i.test(n))).toEqual([]);
    const { broker } = make({ rw: true });
    const r = await broker.handleTool('promote_image', { tag: 'hatchabot-runtime:2026.9.0' }, WHO);
    expect(r).toMatchObject({ ok: false, error: { code: 'FORBIDDEN_TOOL' } });
  });

  it('reads: the candidate list, and the end of a long build log, saying so (HB-2144)', async () => {
    const { broker } = make();
    const l = await broker.handleTool('list_base_images', {}, WHO);
    expect((l as any).data.tags).toHaveLength(4);
    const b = await broker.handleTool('get_base_build', {}, WHO);
    expect((b as any).data.log.length).toBe(5000);
    const given = JSON.parse(answerText('get_base_build', (b as any).data)) as { cut: string; log: string };
    expect(given.log.length).toBeLessThan(4000);
    expect(given.cut).toBe(`log: the last ${given.log.length.toLocaleString('en-US')} of 5,000 characters`);
  });
});

describe('one-call tools (restTools.ts) — resolved at propose time, replayed on confirm', () => {
  const confirm = (broker: Broker, r: any) => broker.confirm(r.pending.confirmId, 'confirm', { fromUserId: 555, chatId: 100 });

  it('a read runs straight away, through the owner-scoped client', async () => {
    const { broker } = make();
    const r = await broker.handleTool('list_crons', { agent: 'Garden Advisor' }, WHO);
    expect((r as any).data).toEqual({ path: '/v1/agents/a1/crons' });
  });

  it('archive: the card names the agent, nothing happens until confirm, then exactly that call', async () => {
    const { broker, api } = make({ rw: true });
    const r = await broker.handleTool('archive_agent', { agent: 'garden-advisor' }, WHO);
    expect((r as any).pending.summary).toMatch(/Archive "Garden Advisor"/);
    expect(api.calls).toEqual([]);
    await confirm(broker, r);
    expect(api.calls).toEqual(['POST /v1/agents/a1/archive {"checkpoint":true}']);
  });

  it('set_source resolves a source NAME to its id, names it on the card, and records it for the next rebuild (one rule with the app and the CLI, 2026-09-26)', async () => {
    const { broker, api } = make({ rw: true });
    const r = await broker.handleTool('set_source', { agent: 'a1', source: 'spare key' }, WHO);
    expect((r as any).pending.summary).toMatch(/"Spare Key"/);
    await confirm(broker, r);
    expect(api.calls).toEqual(['PATCH /v1/agents/a1 {"aiProfileId":"p2"}']); // no rebuild on its own: rebuild_agent is the explicit "now"
  });

  it('an unknown source is refused before any card, listing the options', async () => {
    const { broker } = make({ rw: true });
    const r = await broker.handleTool('set_source', { agent: 'a1', source: 'Nope' }, WHO);
    expect(r).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect((r as any).error.message).toMatch(/Claude Max, Spare Key/);
  });

  it('set_peers resolves every peer against the owner’s fleet and names them on the card', async () => {
    const { broker, api } = make({ rw: true });
    const r = await broker.handleTool('set_peers', { agent: 'a1', peers: ['Market advisor', 'a3'], allow_actions: ['a3'] }, WHO);
    expect((r as any).pending.summary).toMatch(/may ask: Market advisor, Advisor/);
    expect((r as any).pending.summary).toMatch(/ask these to act: Advisor/);
    await confirm(broker, r);
    expect(api.calls).toEqual(['PUT /v1/agents/a1/peers {"peerIds":["a2","a3"],"allowActions":["a3"]}', 'rebuild:a1']);
  });

  it('set_peers at its bounds reads the owner’s fleet once for the whole card, not once per name (HB-0939)', async () => {
    // A target and 32 peers, every one of them allowed to act: the tool's limits.
    const fleet: AgentSummary[] = Array.from({ length: 33 }, (_, i) => ({ id: `f${i}`, name: `Helper ${i}`, slug: `helper-${i}`, state: 'RUNNING', aiProfileId: 'p1' }));
    const peers = fleet.slice(1);
    class FleetApi extends FakeApi {
      lists = 0;
      override async listAgents() { this.lists++; return fleet; }
      override async raw(method: string, path: string, body?: unknown) {
        if (method === 'GET' && path === '/v1/agents/f0/peers') return { candidates: peers.map((a) => ({ id: a.id })) };
        return super.raw(method, path, body);
      }
    }
    const api = new FleetApi(fleet);
    const broker = new Broker(api, new PendingStore(), {});
    broker.setMode(true);
    const r = await broker.handleTool('set_peers', { agent: 'Helper 0', peers: peers.map((a) => a.id), allow_actions: peers.map((a) => a.name) }, WHO);
    expect((r as any).pending.summary).toMatch(/may ask: Helper 1, Helper 2,/);
    expect(api.lists).toBe(1);
    await confirm(broker, r);
    expect(api.calls[0]).toBe(`PUT /v1/agents/f0/peers ${JSON.stringify({ peerIds: peers.map((a) => a.id), allowActions: peers.map((a) => a.id) })}`);
    // Each proposal reads it afresh: a second card sees the fleet as it is then.
    await broker.handleTool('set_peers', { agent: 'f0', peers: ['f1'] }, WHO);
    expect(api.lists).toBe(2);
  });

  it.each(['telegram', 'slack', 'discord'])('%s detach reports the save outcome after confirmation', async kind => {
    const { broker, api } = make({ rw: true });
    for (const parked of [false, true, undefined]) {
      api.raw = async () => ({ parked, released: 'currentbot', removed: kind });
      const proposal = await broker.handleTool(kind === 'telegram' ? 'remove_telegram' : 'remove_channel',
        kind === 'telegram' ? { agent: 'a1' } : { agent: 'a1', channel: kind }, WHO);
      const out = await confirm(broker, proposal);
      const text = (out as any).text;
      if (parked === false) expect(text).toContain(kind === 'telegram' ? '@currentbot detached. Its token could not be saved in its pool.' : 'could not be saved as a spare');
      else if (parked) expect(text).toContain(kind === 'telegram' ? 'back in its pool' : 'saved as a spare');
      else expect(text).not.toMatch(/back in its pool|saved as a spare/);
    }
  });

  it('create_invite puts the link in the done message', async () => {
    const { broker } = make({ rw: true });
    const r = await broker.handleTool('create_invite', { agent: 'a1' }, WHO);
    const out = await confirm(broker, r);
    expect((out as any).text).toMatch(/Invite link: https:\/\/example\.test\/join\/abc123/);
  });

  it('add_cron needs a schedule; delete_base_image refuses the fleet default', async () => {
    const { broker } = make({ rw: true });
    const a = await broker.handleTool('add_cron', { agent: 'a1', name: 'x', message: 'y' }, WHO);
    expect(a).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    const d = await broker.handleTool('delete_base_image', { tag: 'hatchabot-runtime:latest' }, WHO);
    expect(d).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('add_cron publishes the interval bounds enforced at creation', () => {
    expect(toolDef('add_cron')?.input_schema.properties.every_minutes)
      .toMatchObject({ type: 'number', minimum: 0.25, maximum: 43_200 });
  });

  it('add_cron refuses mixed and out-of-range schedules before filing or sending anything', async () => {
    const { broker, api, pending } = make({ rw: true });
    const file = vi.spyOn(pending, 'create');
    const task = { agent: 'a1', name: 'Update', message: 'Check the garden' };
    for (const schedule of [{ cron: '@daily', every_minutes: 0.25 }, { every_minutes: 0.24 }, { every_minutes: 43_201 }]) {
      const result = await broker.handleTool('add_cron', { ...task, ...schedule }, WHO);
      expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
      expect(file).not.toHaveBeenCalled();
      expect(api.calls).toEqual([]);
    }
  });

  it.each([
    [{ every_minutes: 0.25 }, '--every', '15s'],
    [{ every_minutes: 0.26 }, '--every', '16s'],
    [{ every_minutes: 43_200 }, '--every', '720h'],
    [{ cron: ' @daily ' }, '--cron', '@daily'],
    [{ cron: '@daily', tz: null }, '--cron', '@daily'],
    [{ cron: null, every_minutes: 1 }, '--every', '1m'],
    [{ cron: '@daily', every_minutes: null }, '--cron', '@daily'],
  ] as const)('add_cron installs the schedule shown on the card for %j', async (input, flag, value) => {
    const { broker, api } = make({ rw: true });
    const world = await makeWorld(WHO.ownerId);
    onTestFinished(() => world.f.close());
    await seedRunningAgent(world);
    let createStatus: number | undefined;
    const send = vi.spyOn(api, 'raw').mockImplementation(async (method, path, body) => {
      if (method !== 'POST') throw new Error('Expected a task creation');
      const response = await world.f.inject({
        method, url: path, headers: { ...as(WHO.ownerId), 'content-type': 'application/json' }, payload: JSON.stringify(body),
      });
      createStatus = response.statusCode;
      if (response.statusCode >= 400) throw new Error(response.body);
      return response.json();
    });
    const task = { name: 'Update', message: 'Check the garden' };
    const proposal = await broker.handleTool('add_cron', { agent: 'a1', ...task, ...input }, WHO);
    // Given no zone, one on a cron expression is made in the agent's own: said on the card, and named once it is made (HB-2193).
    const shown = flag === '--cron' ? 'on cron ' + value + ' (in the agent\'s own time zone)' : 'every ' + value;
    expect(proposal).toMatchObject({ pending: { summary: expect.stringContaining(shown + '\n') } });
    expect(send).not.toHaveBeenCalled();
    const confirmed = await confirm(broker, proposal);
    expect(createStatus).toBe(201);
    expect(confirmed).toMatchObject({ ok: true, done: true, text: expect.stringMatching(/^✅/) });
    if (flag === '--cron') expect(confirmed).toMatchObject({ text: expect.stringContaining(`Its times are in ${agentTimeZone()}.`) });
    const schedule = 'every_minutes' in input && input.every_minutes !== null ? { everyMinutes: input.every_minutes } : { cron: '@daily' };
    expect(send).toHaveBeenCalledExactlyOnceWith('POST', '/v1/agents/a1/crons', { ...task, ...schedule });
    const add = world.provider.execLog.find(cmd => cmd[0] === 'cron' && cmd[1] === 'add')!;
    expect(add.slice(add.indexOf(flag), add.indexOf(flag) + 2)).toEqual([flag, value]);
    expect(add.includes('--tz') ? add[add.indexOf('--tz') + 1] : undefined).toBe(flag === '--cron' ? agentTimeZone() : undefined);
  });

  it('changes are still refused in read-only mode', async () => {
    const { broker, api } = make();
    const r = await broker.handleTool('remove_telegram', { agent: 'a1' }, WHO);
    expect(r).toMatchObject({ ok: false, error: { code: 'READ_ONLY_MODE' } });
    expect(api.calls).toEqual([]);
  });
});

describe('a base candidate with extra packages', () => {
  it('names them on the card, and refuses anything that is not a package name', async () => {
    const { broker } = make({ rw: true });
    const bad = await broker.handleTool('build_base_candidate', { version: '2026.7.1-2', packages: ['ping; rm -rf /'] }, WHO);
    expect(JSON.stringify(bad)).toMatch(/not a package name/);

    const ok = await broker.handleTool('build_base_candidate', { version: '2026.7.1-2', packages: ['iputils-ping', 'dnsutils'] }, WHO);
    const text = JSON.stringify(ok);
    expect(text).toMatch(/iputils-ping, dnsutils/);   // the card says what it adds
    expect(text).toMatch(/CANDIDATE/);                 // and that nothing changes yet
  });
});

describe('night review, 2026-09-27: what a card shows is what runs', () => {
  const confirm = (broker: Broker, r: any) => broker.confirm(r.pending.confirmId, 'confirm', { fromUserId: 555, chatId: 100 });

  it('add_cron shows the whole message, not its first 300 characters', async () => {
    const { broker } = make({ rw: true });
    const long = 'harmless start. ' + 'x'.repeat(400) + ' THE HIDDEN TAIL';
    const r = await broker.handleTool('add_cron', { agent: 'a1', name: 'daily', message: long, cron: '0 8 * * *' }, WHO);
    expect((r as any).pending.summary).toContain('THE HIDDEN TAIL');
  });

  it("set_class ignores a __className the model supplied: clearing says it clears", async () => {
    const { broker } = make({ rw: true });
    const r = await broker.handleTool('set_class', { agent: 'a1', class: '', __className: 'Premium' }, WHO);
    expect((r as any).pending.summary).toMatch(/Remove "Garden Advisor" from its class/);
    expect((r as any).pending.summary).not.toMatch(/Premium/);
  });

  it('restore_snapshot refuses a dot-segment id before any card', async () => {
    const { broker, api } = make({ rw: true });
    for (const snapshot of ['..', '.']) {
      const r = await broker.handleTool('restore_snapshot', { agent: 'a1', snapshot }, WHO);
      expect(r).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
    expect(api.calls).toEqual([]);
  });

  it('delete_base_image of a derived image with a row is refused when the card is written', async () => {
    const { broker } = make({ rw: true });
    const r = await broker.handleTool('delete_base_image', { tag: 'hatchabot-runtime:derived-ml-tools' }, WHO);
    expect(r).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(JSON.stringify(r)).toMatch(/remove_image/);
  });

  it("delete_base_image of a runner's derived image is refused before the card while a Rebuild of it runs here, or with no copy here (HB-1572 review 1)", async () => {
    const tag = 'hatchabot-runtime:derived-ml-tools';
    const building = make({ rw: true });
    Object.assign(building.api.images[0]!, { machine: { name: 'Shed' }, rebuildingHere: true });
    expect(await building.broker.handleTool('delete_base_image', { tag }, WHO)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', message: expect.stringContaining('is being built on this machine') } });
    const none = make({ rw: true });
    Object.assign(none.api.images[0]!, { machine: { name: 'Shed' } });
    none.api.baseTags = none.api.baseTags.filter((t) => t.tag !== tag);
    expect(await none.broker.handleTool('delete_base_image', { tag }, WHO)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND', message: `Nothing to delete on this machine: "ml-tools"'s image is on Shed, and this machine has no copy of it.` } });
    for (const w of [building, none]) expect(w.api.calls).toEqual([]);
  });

  it("delete_base_image of this machine's copy of a runner's derived image is a card, as the route deletes it as a tag (HB-1572)", async () => {
    for (const [machine, refused] of [[{ name: 'Shed' }, false], [{ here: true }, true], [{ unknown: true, onThisMachine: true }, true], [{ removed: true }, true], [undefined, true]] as const) {
      const { broker, api } = make({ rw: true });
      (api.images[0] as Record<string, unknown>).machine = machine;
      const r = await broker.handleTool('delete_base_image', { tag: 'hatchabot-runtime:derived-ml-tools' }, WHO);
      if (refused) expect(r, JSON.stringify(machine)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
      else expect(r).toMatchObject({ pending: { summary: expect.stringContaining('hatchabot-runtime:derived-ml-tools') } });
    }
  });

  it("the real HTTP client gives remove_image the note the server's Delete answers, and nothing from an answer with none (HB-1572)", async () => {
    const { HttpApiClient } = await import('../src/mgmt/apiClient.js');
    for (const [answer, note] of [[{ deleted: true, note: 'Its image stays on Shed.' }, 'Its image stays on Shed.'], [{ deleted: true }, undefined], [{ deleted: true, note: 3 }, undefined], [null, undefined]] as const) {
      const api = new HttpApiClient(async (method, path) => {
        if (method === 'DELETE' && path === '/v1/images/ml-tools') return answer;
        throw new Error(`not expected: ${method} ${path}`);
      });
      expect(await api.removeImage('ml-tools')).toBe(note);
    }
  });

  it("remove_image's answer says what the server says the Delete left behind (a runner's image stays there, HB-1572)", async () => {
    const { broker, api } = make({ rw: true });
    api.images[0]!.pinnedBy = 0;
    api.removeNote = 'Its image stays on Shed: docker rmi hatchabot-runtime:derived-ml-tools there frees the space, once no container there uses it.';
    await broker.handleTool('remove_image', { name: 'ml-tools' }, WHO);
    const done = await broker.confirm('c_1', 'confirm', { fromUserId: 555, chatId: 100 });
    expect((done as { text: string }).text).toContain('\nIts image stays on Shed: docker rmi hatchabot-runtime:derived-ml-tools there frees the space');
  });

  it('approve_member names who it admits, and refuses a code nobody is waiting with', async () => {
    const { broker, api } = make({ rw: true });
    api.pairing = [{ code: 'ABCD1234', meta: { firstName: 'Sam', username: 'sam_example' } }];
    const r = await broker.handleTool('approve_member', { agent: 'a1', code: 'ABCD1234' }, WHO);
    expect((r as any).pending.summary).toMatch(/Admit “Sam” @sam_example \(code ABCD1234\)/);
    const bad = await broker.handleTool('approve_member', { agent: 'a1', code: 'ZZZZ9999' }, WHO);
    expect(bad).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    await confirm(broker, r);
    expect(api.calls).toEqual(['approve:a1:ABCD1234']);
  });
});

describe('proposals: a waiting card is not pushed out by a busy day (audit #080)', () => {
  it('stays in the list, and in the open-card count, behind 50 newer resolved ones', async () => {
    const store = new Store(new Database(':memory:'));
    const now = Date.now();
    const card = (id: string, createdAtMs: number): PendingConfirm => ({ id, ownerId: 'user-owner', chatId: 0, fromUserId: 0, messageId: 0, tool: 'stop_agent', resolved: { agentId: 'a1', agentName: 'Kitchen' }, summary: 'Stop Kitchen', createdAtMs, expiresAtMs: now + 3600_000, status: 'pending', source: 'agent' });
    for (let i = 0; i < 3; i++) store.mgmtCards.putMgmtProposal(card(`waiting-${i}`, now - 100_000 + i));
    for (let i = 0; i < 50; i++) {
      store.mgmtCards.putMgmtProposal(card(`done-${i}`, now - 50_000 + i));
      store.mgmtCards.resolveMgmtProposal(`done-${i}`, 'confirmed', now - 49_000 + i);
      store.mgmtCards.setMgmtProposalOutcome(`done-${i}`, 'Stopped.', 'confirmed');
    }
    const listed = store.listMgmtProposals<PendingConfirm>('user-owner', now);
    expect(listed.filter((p) => p.status === 'pending').map((p) => p.id)).toEqual(['waiting-2', 'waiting-1', 'waiting-0']);
    expect(listed.filter((p) => p.status !== 'pending')).toHaveLength(50);
    expect(listed[0]!.id).toBe('done-49'); // newest first, as before

    const f = Fastify();
    try {
      registerMgmtChat(f, { store, cards: createMgmtCards({ store }) });
      const res = await f.inject({ method: 'GET', url: '/v1/proposals', headers: as() });
      expect(res.statusCode).toBe(200);
      expect(res.json().pending.map((p: { confirmId: string }) => p.confirmId)).toEqual(['waiting-2', 'waiting-1', 'waiting-0']);
      expect(res.json().recent).toHaveLength(10);
    } finally { await f.close(); }
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockProvider } from '../src/providers/mockProvider.js';
import { Store } from '../src/store/store.js';
import { registerRoutes } from '../src/api/routes.js';
import { containerAgeDays, inQuietHours, overdueByAge, pickAutoRebuilds, rebuildMaxAgeDays, rebuildNeed, rebuildPolicy, type RebuildCandidate, type SetupChange } from '../src/domain/rebuildPolicy.js';

/**
 * Releases can now say "every agent needs a rebuild", and the machine acts on
 * it: v1.16 moved agents onto an isolated network, and a week later most of the
 * development machine's agents were still on the shared one — nothing told
 * anyone, and the app badged every image difference alike (2026-09-23: 7
 * running agents still there).
 */

const CHANGES: SetupChange[] = [
  { gen: 1, version: '9.0.0', level: 'recommended', why: 'its tools folder moved' },
  { gen: 2, version: '9.1.0', level: 'optional', why: 'a label changed' },
  { gen: 3, version: '9.2.0', level: 'required', why: 'its mounts were tightened' },
];

describe('rebuildNeed', () => {
  it('a current container needs nothing', () => {
    expect(rebuildNeed({ containerGen: 3, onAgentNetwork: true }, false, CHANGES)).toBeUndefined();
    expect(rebuildNeed({}, false, [])).toBeUndefined(); // before any change existed: generation 0 is current
  });
  it('the shared network is required; an image is only recommended', () => {
    expect(rebuildNeed({ onAgentNetwork: false }, true, [])).toEqual({
      level: 'required',
      reasons: ['it is still on the shared network, where other agents can reach it', 'a newer runtime image is available'],
    });
    expect(rebuildNeed({ onAgentNetwork: true }, true, [])?.level).toBe('recommended');
  });
  it('the image reason says what the rebuild changes, in the two OpenClaw versions', () => {
    expect(rebuildNeed({}, true, [], { running: '2026.7.1-2', current: '2026.9.6' })?.reasons)
      .toEqual(['the fleet default moved to OpenClaw 2026.9.6 — this one still runs 2026.7.1-2']);
    expect(rebuildNeed({}, true, [], { running: '2026.9.6', current: '2026.9.6' })?.reasons)
      .toEqual(['the fleet default image was rebuilt (same OpenClaw 2026.9.6) — this one runs the previous build']);
    expect(rebuildNeed({}, true, [], {})?.reasons).toEqual(['a newer runtime image is available']);
  });
  it('each release the container predates adds its reason; optional ones never badge', () => {
    expect(rebuildNeed({ containerGen: 0 }, false, CHANGES)).toEqual({
      level: 'required', reasons: ['its mounts were tightened', 'its tools folder moved'],
    });
    expect(rebuildNeed({ containerGen: 1 }, false, CHANGES)?.reasons).toEqual(['its mounts were tightened']);
    expect(rebuildNeed({ containerGen: 2 }, false, CHANGES.slice(0, 2))).toBeUndefined();
  });
});

describe('policy', () => {
  it('defaults to required-only; nonsense falls back to it', () => {
    expect(rebuildPolicy({})).toBe('required-only');
    expect(rebuildPolicy({ HATCHABOT_REBUILD_POLICY: 'yolo' })).toBe('required-only');
    expect(rebuildPolicy({ HATCHABOT_REBUILD_POLICY: 'auto' })).toBe('auto');
  });
  it('quiet hours, including across midnight', () => {
    const at = (h: number) => new Date(2026, 8, 23, h, 30);
    expect(inQuietHours(at(3), '3-5')).toBe(true);
    expect(inQuietHours(at(5), '3-5')).toBe(false);
    expect(inQuietHours(at(23), '23-5')).toBe(true);
    expect(inQuietHours(at(2), '23-5')).toBe(true);
    expect(inQuietHours(at(12), '23-5')).toBe(false);
  });
});

describe('pickAutoRebuilds', () => {
  const now = new Date('2026-09-23T12:00:00Z');
  const ago = (min: number) => new Date(now.getTime() - min * 60_000).toISOString();
  const req = { level: 'required' as const, reasons: ['x'] };
  const rec = { level: 'recommended' as const, reasons: ['y'] };
  const c = (id: string, over: Partial<RebuildCandidate> = {}): RebuildCandidate =>
    ({ id, need: req, state: 'RUNNING', busy: false, lastActiveAt: ago(60), activityRead: true, ...over });

  it('never one mid-conversation, stopped, busy, or the Hatchabot agent', () => {
    expect(pickAutoRebuilds([
      c('chatting', { lastActiveAt: ago(3) }),
      c('stopped', { state: 'STOPPED' }),
      c('busy', { busy: true }),
      c('ops', { ops: true }),
      c('current', { need: undefined }),
      c('idle'),
    ], 'required-only', now)).toEqual(['idle']);
  });
  it('never one whose activity could not be read: no reading is not idleness (#157)', () => {
    expect(pickAutoRebuilds([
      c('unread', { lastActiveAt: undefined, activityRead: false }),
      c('switch', { need: undefined, switchPending: true, lastActiveAt: undefined, activityRead: false }),
      c('fresh', { lastActiveAt: undefined }),
    ], 'auto', now, { quiet: true })).toEqual(['fresh']);
  });
  it('recommended ones only under auto, only in the quiet hours', () => {
    const list = [c('r', { need: rec })];
    expect(pickAutoRebuilds(list, 'required-only', now, { quiet: true })).toEqual([]);
    expect(pickAutoRebuilds(list, 'auto', now, { quiet: false })).toEqual([]);
    expect(pickAutoRebuilds(list, 'auto', now, { quiet: true })).toEqual(['r']);
  });
  it('one only too old is rebuilt in the quiet hours under any policy but manual, and never mid-conversation (HB-1611)', () => {
    const old = [c('old', { need: undefined, overdue: true }), c('young', { need: undefined })];
    for (const policy of ['required-only', 'auto'] as const) {
      expect(pickAutoRebuilds(old, policy, now, { quiet: true })).toEqual(['old']);
      expect(pickAutoRebuilds(old, policy, now, { quiet: false })).toEqual([]);
    }
    expect(pickAutoRebuilds(old, 'manual', now, { quiet: true })).toEqual([]);
    expect(pickAutoRebuilds([c('chatting', { need: undefined, overdue: true, lastActiveAt: ago(3) }), c('unread', { need: undefined, overdue: true, activityRead: false })], 'auto', now, { quiet: true })).toEqual([]);
    // A required one still goes first, and at any hour.
    expect(pickAutoRebuilds([c('old', { need: undefined, overdue: true }), c('req')], 'required-only', now, { quiet: true })).toEqual(['req', 'old']);
  });
  it('the age limit: 30 days unless set, 0 for none, a value that is no whole number of days up to a year is the default; an unknown age is never too old', () => {
    for (const [set, days] of [[undefined, 30], ['', 30], ['45', 45], ['0', 0], ['365', 365], ['366', 30], ['-1', 30], ['2.5', 30], ['soon', 30]] as const) {
      expect(rebuildMaxAgeDays({ ...(set === undefined ? {} : { HATCHABOT_REBUILD_MAX_AGE_DAYS: set }) }), String(set)).toBe(days);
    }
    const made = (daysAgo: number) => new Date(now.getTime() - daysAgo * 86_400_000).toISOString();
    expect(containerAgeDays(made(30.5), now)).toBe(30);
    expect([overdueByAge(made(29.9), now, 30), overdueByAge(made(30), now, 30), overdueByAge(made(400), now, 0), overdueByAge(undefined, now, 30), overdueByAge('not a date', now, 30)])
      .toEqual([false, true, false, false, false]);
  });
  it('manual does nothing; a few at a time, required first, longest idle first', () => {
    expect(pickAutoRebuilds([c('a')], 'manual', now)).toEqual([]);
    expect(pickAutoRebuilds([
      c('rec-old', { need: rec, lastActiveAt: ago(900) }),
      c('req-new', { lastActiveAt: ago(20) }),
      c('req-old', { lastActiveAt: ago(500) }),
      c('never-used', { lastActiveAt: undefined }),
    ], 'auto', now, { quiet: true, max: 3 })).toEqual(['never-used', 'req-old', 'req-new']);
  });
});

describe('over the API', () => {
  const OWNER = 'o';
  const H = { 'x-hatchabot-owner': OWNER };
  afterEach(() => { delete process.env.HATCHABOT_REBUILD_POLICY; delete process.env.HATCHABOT_ENV_FILE; });

  async function box() {
    const store = new Store(new Database(':memory:'));
    store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
    store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'm', secretRef: 'ai/p1', createdAt: 'now' } as never);
    const provider = new MockProvider();
    const provision = vi.spyOn(provider, 'provision');
    const f = Fastify();
    await registerRoutes(f, {
      store, secrets: { put: async () => {}, get: async () => 'x', delete: async () => {} },
      providers: new Map([['mock', provider]]), channel: { kind: 'telegram', pool: { owns: () => false } },
    } as never);
    const agent = (id: string, state = 'RUNNING', extra: Record<string, unknown> = {}) => store.insertAgent({
      id, ownerId: OWNER, name: id, slug: id, state, aiProfileId: 'p1', hostId: 'h1', runtimeRef: `docker://${id}`,
      persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now', ...extra,
    } as never);
    return { store, provider, provision, f, agent };
  }

  it('the list says which agents need a rebuild, and why', async () => {
    const b = await box();
    b.agent('old'); b.agent('fine');
    b.provider.infoOverride.set('docker://old', { onAgentNetwork: false });
    b.provider.infoOverride.set('docker://fine', { onAgentNetwork: true });
    const list = (await b.f.inject({ method: 'GET', url: '/v1/agents', headers: H })).json() as any[];
    expect(list.find((a) => a.id === 'old').rebuild).toEqual({ level: 'required', reasons: [expect.stringMatching(/shared network/)] });
    expect(list.find((a) => a.id === 'fine').rebuild).toBeUndefined();
  });

  it('the sweep rebuilds the required, idle, running ones — and nothing under manual', async () => {
    const b = await box();
    b.agent('old'); b.agent('fine'); b.agent('parked', 'STOPPED');
    b.agent('hatchabot', 'RUNNING', { ops: true });
    for (const id of ['old', 'parked', 'hatchabot']) b.provider.infoOverride.set(`docker://${id}`, { onAgentNetwork: false });
    b.provider.execShell = async () => ({ code: 0, stdout: '', stderr: '' }); // its conversations: none, so idle
    const sweep = (b.f as any).rebuildSweep as (now?: Date) => Promise<string[]>;

    process.env.HATCHABOT_REBUILD_POLICY = 'manual';
    expect(await sweep()).toEqual([]);
    process.env.HATCHABOT_REBUILD_POLICY = 'required-only';
    expect(await sweep()).toEqual(['old']);
    await new Promise((r) => setTimeout(r, 50));
    expect(b.provision.mock.calls.map((c) => c[0].agentId)).toEqual(['old']);
  });

  it('the sweep rebuilds an agent whose container is past the age limit, in the quiet hours only, and says why; not under manual, not with no limit (HB-1611)', async () => {
    const b = await box();
    b.agent('aged'); b.agent('recent'); b.agent('unknown'); b.agent('parked', 'STOPPED');
    const night = new Date(2026, 8, 23, 3, 30), noon = new Date(2026, 8, 23, 12, 0);
    const made = (daysAgo: number) => new Date(night.getTime() - daysAgo * 86_400_000).toISOString();
    b.provider.infoOverride.set('docker://aged', { onAgentNetwork: true, containerCreatedAt: made(31) });
    b.provider.infoOverride.set('docker://parked', { onAgentNetwork: true, containerCreatedAt: made(90) });
    b.provider.infoOverride.set('docker://recent', { onAgentNetwork: true, containerCreatedAt: made(3) });
    b.provider.infoOverride.set('docker://unknown', { onAgentNetwork: true });
    b.provider.execShell = async () => ({ code: 0, stdout: '', stderr: '' }); // its conversations: none, so idle
    const sweep = (b.f as any).rebuildSweep as (now?: Date) => Promise<string[]>;
    try {
      // Nothing it needs by any signal: before the limit it waited for ever.
      expect(await sweep(noon)).toEqual([]);
      process.env.HATCHABOT_REBUILD_POLICY = 'manual';
      expect(await sweep(night)).toEqual([]);
      delete process.env.HATCHABOT_REBUILD_POLICY;
      process.env.HATCHABOT_REBUILD_MAX_AGE_DAYS = '0';
      expect(await sweep(night)).toEqual([]);
      process.env.HATCHABOT_REBUILD_MAX_AGE_DAYS = '60';
      expect(await sweep(night)).toEqual([]);
      delete process.env.HATCHABOT_REBUILD_MAX_AGE_DAYS;
      // The default policy and limit, at night: the aged one alone, never the stopped one.
      expect(await sweep(night)).toEqual(['aged']);
      await new Promise((r) => setTimeout(r, 50));
      expect(b.provision.mock.calls.map((c) => c[0].agentId)).toEqual(['aged']);
      const said = b.store.listEvents(['aged']).find((e) => e.event === 'rebuild.auto');
      expect(said?.detail).toMatchObject({ level: 'age', reasons: ['its container is 31 days old, and this machine rebuilds each agent every 30 days'] });
    } finally { delete process.env.HATCHABOT_REBUILD_MAX_AGE_DAYS; }
  });

  it('the age limit is read and set with the policy: alone or together, checked before anything is written (HB-1611)', async () => {
    const b = await box();
    const dir = mkdtempSync(join(tmpdir(), 'hb-rebuild-age-'));
    process.env.HATCHABOT_ENV_FILE = join(dir, '.env');
    writeFileSync(join(dir, '.env'), '# made up\n');
    try {
      expect((await b.f.inject({ method: 'GET', url: '/v1/rebuild-policy', headers: H })).json()).toMatchObject({ policy: 'required-only', maxAgeDays: 30, maxAgeMost: 365 });
      for (const bad of [{ maxAgeDays: -1 }, { maxAgeDays: 366 }, { maxAgeDays: 1.5 }, { maxAgeDays: '45' }, { maxAgeDays: 45, policy: 'sometimes' }, {}]) {
        expect((await b.f.inject({ method: 'PUT', url: '/v1/rebuild-policy', headers: H, payload: bad })).statusCode, JSON.stringify(bad)).toBe(400);
      }
      expect(readFileSync(join(dir, '.env'), 'utf8')).toBe('# made up\n');
      expect((await b.f.inject({ method: 'PUT', url: '/v1/rebuild-policy', headers: H, payload: { maxAgeDays: 45 } })).json()).toEqual({ policy: 'required-only', maxAgeDays: 45 });
      expect((await b.f.inject({ method: 'PUT', url: '/v1/rebuild-policy', headers: H, payload: { policy: 'auto', maxAgeDays: 0 } })).json()).toEqual({ policy: 'auto', maxAgeDays: 0 });
      expect(readFileSync(join(dir, '.env'), 'utf8')).toMatch(/HATCHABOT_REBUILD_MAX_AGE_DAYS=0[\s\S]*HATCHABOT_REBUILD_POLICY=auto/);
      // The policy alone, as before.
      expect((await b.f.inject({ method: 'PUT', url: '/v1/rebuild-policy', headers: H, payload: { policy: 'manual' } })).json()).toEqual({ policy: 'manual', maxAgeDays: 0 });
    } finally { delete process.env.HATCHABOT_REBUILD_MAX_AGE_DAYS; rmSync(dir, { recursive: true, force: true }); }
  });

  it('an idle agent waiting for a required rebuild is not put to sleep before the sweep rebuilds it, unless rebuilds are manual (HB-0034)', async () => {
    const b = await box();
    b.agent('sleepy-old'); b.agent('sleepy-fine');
    b.provider.infoOverride.set('docker://sleepy-old', { onAgentNetwork: false });
    b.provider.infoOverride.set('docker://sleepy-fine', { onAgentNetwork: true });
    b.provider.execShell = async () => ({ code: 0, stdout: '{}', stderr: '' }); // its conversations: none, so idle
    process.env.HATCHABOT_HIBERNATE_AFTER = '5m';
    try {
      const blocker = async (id: string) => (await b.f.inject({ method: 'GET', url: `/v1/agents/${id}/hibernate`, headers: H })).json().blocker;
      expect(await blocker('sleepy-old')).toBe('a required rebuild comes first');
      // Past the rebuild check (the stub has no task list to read next).
      expect(await blocker('sleepy-fine')).toBe('its scheduled tasks could not be read');
      process.env.HATCHABOT_REBUILD_POLICY = 'manual';
      expect(await blocker('sleepy-old')).toBe('its scheduled tasks could not be read'); // nothing would rebuild it: it may sleep
    } finally { delete process.env.HATCHABOT_HIBERNATE_AFTER; }
  });

  it('the sweep leaves an agent whose conversations could not be read (#157)', async () => {
    const b = await box();
    b.agent('unread');
    b.provider.infoOverride.set('docker://unread', { onAgentNetwork: false });
    let readable = false;
    b.provider.execShell = async () => (readable ? { code: 0, stdout: '', stderr: '' } : { code: 1, stdout: '', stderr: 'Error response from daemon: container is restarting' });
    process.env.HATCHABOT_REBUILD_POLICY = 'required-only';
    const sweep = (b.f as any).rebuildSweep as (now?: Date) => Promise<string[]>;
    expect(await sweep()).toEqual([]);
    readable = true; // read: no conversations at all — idle
    expect(await sweep()).toEqual(['unread']);
  });

  it('the sweep looks at a big fleet a few agents at a time, not every container at once (HB-1128)', async () => {
    const b = await box();
    for (let i = 0; i < 40; i++) {
      b.agent(`a${i}`);
      b.provider.infoOverride.set(`docker://a${i}`, { onAgentNetwork: false }); // each needs a rebuild: its activity is read too
    }
    const counter = () => {
      let now = 0;
      const c = {
        calls: 0, most: 0,
        async around<T>(fn: () => Promise<T>): Promise<T> {
          c.calls++; now++; c.most = Math.max(c.most, now);
          try { await new Promise((r) => setTimeout(r, 2)); return await fn(); } finally { now--; }
        },
      };
      return c;
    };
    const infos = counter();
    const reads = counter();
    const info = b.provider.info.bind(b.provider);
    b.provider.info = (ref: string) => infos.around(() => info(ref));
    // Its conversations can't be read: nothing is picked, so no rebuild adds calls of its own.
    b.provider.execShell = (async () => reads.around(async () => ({ code: 1, stdout: '', stderr: 'container is restarting' }))) as never;
    process.env.HATCHABOT_REBUILD_POLICY = 'required-only';
    const sweep = (b.f as any).rebuildSweep as (now?: Date) => Promise<string[]>;
    expect(await sweep()).toEqual([]);
    expect(infos.calls).toBe(40);
    expect(reads.calls).toBeGreaterThanOrEqual(40);
    expect(infos.most).toBeLessThanOrEqual(6);
    expect(reads.most).toBeLessThanOrEqual(6);
  });

  it('a sweep that starts while one is still looking does nothing: one sweep at a time (HB-1128)', async () => {
    const b = await box();
    for (let i = 0; i < 8; i++) {
      b.agent(`a${i}`);
      b.provider.infoOverride.set(`docker://a${i}`, { onAgentNetwork: false });
    }
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let infos = 0;
    const info = b.provider.info.bind(b.provider);
    b.provider.info = async (ref: string) => { infos++; await held; return info(ref); };
    b.provider.execShell = (async () => ({ code: 1, stdout: '', stderr: 'container is restarting' })) as never;
    process.env.HATCHABOT_REBUILD_POLICY = 'required-only';
    const sweep = (b.f as any).rebuildSweep as (now?: Date) => Promise<string[]>;
    const first = sweep();
    try {
      await vi.waitFor(() => expect(infos).toBe(6));
      // The next interval's, while the first still waits on its looks: done at once, having looked at nothing.
      const second = await Promise.race([sweep(), new Promise((r) => setTimeout(() => r('still looking'), 200))]);
      expect(second).toEqual([]);
      expect(infos).toBe(6);
    } finally {
      release();
    }
    expect(await first).toEqual([]);
    expect(infos).toBe(8);
    // Once it is done, the next one runs.
    await sweep();
    expect(infos).toBe(16);
  });

  it('starting a stopped agent that needs a required rebuild brings it up rebuilt', async () => {
    const b = await box();
    b.agent('parked', 'STOPPED');
    b.provider.infoOverride.set('docker://parked', { onAgentNetwork: false });
    const res = await b.f.inject({ method: 'POST', url: '/v1/agents/parked/start', headers: H, payload: {} });
    expect(res.statusCode).toBe(202);
    expect(res.json().rebuilding).toBe(true);
    await vi.waitFor(() => expect(b.store.getAgent('parked')!.state).toBe('RUNNING'), { timeout: 5000 });
    expect(b.provision).toHaveBeenCalled();
  });

  it('under manual, start is just a start', async () => {
    const b = await box();
    process.env.HATCHABOT_REBUILD_POLICY = 'manual';
    vi.spyOn(b.provider, 'start').mockResolvedValue(undefined as never);
    b.agent('parked', 'STOPPED');
    b.provider.infoOverride.set('docker://parked', { onAgentNetwork: false });
    const res = await b.f.inject({ method: 'POST', url: '/v1/agents/parked/start', headers: H, payload: {} });
    expect(res.json()).toMatchObject({ state: 'RUNNING' });
    expect(b.provision).not.toHaveBeenCalled();
  });

  it('only the machine owner sets the policy; it is written to .env and applies at once', async () => {
    const b = await box();
    const dir = mkdtempSync(join(tmpdir(), 'hb-rp-'));
    process.env.HATCHABOT_ENV_FILE = join(dir, '.env');
    writeFileSync(process.env.HATCHABOT_ENV_FILE, 'PORT=8080\n');
    expect((await b.f.inject({ method: 'PUT', url: '/v1/rebuild-policy', headers: { 'x-hatchabot-owner': 'someone-else' }, payload: { policy: 'manual' } })).statusCode).toBe(403);
    expect((await b.f.inject({ method: 'PUT', url: '/v1/rebuild-policy', headers: H, payload: { policy: 'whenever' } })).statusCode).toBe(400);
    const ok = await b.f.inject({ method: 'PUT', url: '/v1/rebuild-policy', headers: H, payload: { policy: 'auto' } });
    expect(ok.json()).toEqual({ policy: 'auto', maxAgeDays: 30 });
    expect(readFileSync(process.env.HATCHABOT_ENV_FILE, 'utf8')).toMatch(/^HATCHABOT_REBUILD_POLICY=auto$/m);
    expect((await b.f.inject({ method: 'GET', url: '/v1/rebuild-policy', headers: H })).json().policy).toBe('auto');
  });
});

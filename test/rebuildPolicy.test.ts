import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testWorld } from './helpers/testWorld.js';
import { containerAgeDays, firstQuietAt, inQuietHours, overdueByAge, pickAutoRebuilds, rebuildDueAt, rebuildMaxAgeDays, rebuildNeed, rebuildPolicy, type RebuildCandidate, type SetupChange } from '../src/domain/rebuildPolicy.js';
import { seedRunningAgent, as } from './support/world.js';
import { buildRuntimeSpec, recordApplied } from '../src/orchestrator/provisioning/runtimeSpec.js';
import { rebuildAgent } from '../src/orchestrator/provisioning/rebuild.js';
import { setStepHookForTests } from '../src/orchestrator/coordination/operations.js';
import { dirs, worlds, world } from './helpers/trackedWorlds.js';
import { until } from './helpers/until.js';
import { quietOperations } from './helpers/quietOperations.js';
import { NO_OPS_DOOR } from '../src/ops/opsServer.js';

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
  it('a clock that is not the one the agents are given now is recommended, and names both (HB-2193)', () => {
    const need = (keeps: string | undefined, given: string | undefined) => rebuildNeed({ timeZone: keeps }, false, [], undefined, given);
    const told = (keeps: string, given: string) => ({ level: 'recommended', reasons: [`its clock still runs on ${keeps}, not ${given}; a rebuild changes it, and the hour of any task with no zone of its own`] });
    // As the container's TZ spells it, whatever Intl calls that zone.
    for (const [keeps, given] of [['UTC', 'America/Toronto'], ['America/New_York', 'Europe/Paris'], ['EST', 'America/Toronto'], ['Europe/Kyiv', 'UTC'], ['Asia/Kolkata', 'Europe/Kyiv']] as const) expect(need(keeps, given)).toEqual(told(keeps, given));
    // The clocks: an hour off for a few weeks of spring, and the same hour of another day, are other ones.
    for (const [keeps, given] of [['America/Phoenix', 'America/Denver'], ['Africa/Cairo', 'Europe/Athens'], ['Pacific/Kiritimati', 'Pacific/Honolulu']] as const) expect(need(keeps, given)).toEqual(told(keeps, given));
    // Judged by the coming year: London and Lagos had one clock all through 1970, and have two now.
    expect(need('Africa/Lagos', 'Europe/London')).toEqual(told('Africa/Lagos', 'Europe/London'));
    // The same clock, by the same name, another of its names, or another zone's.
    // (Not Vancouver's and Los Angeles': newer zone data, as of Node 22.24, has them apart.)
    for (const [keeps, given] of [['America/Toronto', 'America/Toronto'], ['Etc/UTC', 'UTC'], ['US/Eastern', 'America/New_York'], ['Asia/Kolkata', 'Asia/Calcutta'],
      ['America/New_York', 'America/Toronto'], ['Europe/Berlin', 'Europe/Zurich'], ['Europe/Paris', 'Europe/Brussels'], ['Australia/Melbourne', 'Australia/Sydney']] as const) expect(need(keeps, given), `${keeps} ${given}`).toBeUndefined();
    // Not read, not a zone's name, or not to be judged (a TZ of its own): nothing is said.
    expect(need(undefined, 'America/Toronto')).toBeUndefined();
    expect(need('EST5EDT,M3.2.0,M11.1.0', 'America/Toronto')).toBeUndefined();
    expect(need('UTC', undefined)).toBeUndefined();
    // In the wrong capitals it is no zone in a container, whose clock keeps UTC.
    for (const [typed, given] of [['america/toronto', 'America/Toronto'], ['asia/kolkata', 'Asia/Calcutta'], ['ASIA/KOLKATA', 'Asia/Calcutta'], ['Asia/kolkata', 'Asia/Calcutta']] as const) expect(need(typed, given)).toEqual(told('UTC', given));
    expect(need('utc', 'UTC')).toBeUndefined();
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
  it('quiet hours by the household\'s clocks, not the machine\'s: across midnight, and on the two nights the clocks change (HB-2223)', () => {
    const inThem = (spec: string, ...at: string[]) => at.map((t) => inQuietHours(new Date(t), spec, 'America/Toronto'));
    // Five hours behind UTC in winter: 22:30 there, 02:59, 03:00, 04:59, 05:00.
    expect(inThem('3-5', '2026-12-28T03:30:00Z', '2026-12-28T07:59:00Z', '2026-12-28T08:00:00Z', '2026-12-28T09:59:00Z', '2026-12-28T10:00:00Z')).toEqual([false, false, true, true, false]);
    // 22:59, 23:00, 00:30, 01:00.
    expect(inThem('23-1', '2026-12-28T03:59:00Z', '2026-12-28T04:00:00Z', '2026-12-28T05:30:00Z', '2026-12-28T06:00:00Z')).toEqual([false, true, true, false]);
    // 14 March 2027: 01:59 is followed by 03:00. 7 November: 01:00 to 02:00 comes twice.
    expect(inThem('3-5', '2027-03-14T06:59:00Z', '2027-03-14T07:00:00Z', '2027-03-14T08:59:00Z', '2027-03-14T09:00:00Z')).toEqual([false, true, true, false]);
    expect(inThem('3-5', '2027-11-07T07:59:00Z', '2027-11-07T08:00:00Z', '2027-11-07T09:59:00Z', '2027-11-07T10:00:00Z')).toEqual([false, true, true, false]);
    expect(inThem('1-2', '2027-11-07T04:59:00Z', '2027-11-07T05:00:00Z', '2027-11-07T06:59:00Z', '2027-11-07T07:00:00Z')).toEqual([false, true, true, false]);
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
    const { store, provider, f, register } = testWorld({ secrets: { put: async () => {}, get: async () => 'x', delete: async () => {} } });
    store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
    store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'm', secretRef: 'ai/p1', createdAt: 'now' } as never);
    const provision = vi.spyOn(provider, 'provision');
    const routes = await register({
      channel: { kind: 'telegram', pool: { owns: () => false } } as never,
    });
    // Each with its volume on this Docker, where a rebuild's first look asks for it (HB-1739).
    const agent = (id: string, state = 'RUNNING', extra: Record<string, unknown> = {}) => {
      store.insertAgent({
        id, ownerId: OWNER, name: id, slug: id, state, aiProfileId: 'p1', hostId: 'h1', runtimeRef: `docker://${id}`,
        persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now', ...extra,
      } as never);
      provider.seedVolume(`docker://${id}`);
    };
    /**
     * Until each agent the sweep kicked has had its rebuild end, and no rebuild of these
     * agents is queued or running: one kicked that it did not say would be at the provider by then.
     */
    const rebuildsEnded = (kicked: string[], ids: string[]) => until(`the rebuilds of ${kicked.join(', ')} to end`, () => {
      const ops = store.listOperations(ids).filter((o) => o.kind === 'rebuild');
      return kicked.every((id) => ops.some((o) => o.agentId === id)) && ops.every((o) => o.status !== 'queued' && o.status !== 'running');
    });
    return { store, provider, provision, f, agent, routes, rebuildsEnded };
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
    const sweep = b.routes.services.lifecycle.rebuilds.rebuildSweep;

    process.env.HATCHABOT_REBUILD_POLICY = 'manual';
    expect(await sweep()).toEqual([]);
    process.env.HATCHABOT_REBUILD_POLICY = 'required-only';
    expect(await sweep()).toEqual(['old']);
    await b.rebuildsEnded(['old'], ['old', 'fine', 'parked', 'hatchabot']);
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
    const sweep = b.routes.services.lifecycle.rebuilds.rebuildSweep;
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
      await b.rebuildsEnded(['aged'], ['aged', 'recent', 'unknown', 'parked']);
      expect(b.provision.mock.calls.map((c) => c[0].agentId)).toEqual(['aged']);
      const said = b.store.listEvents(['aged']).find((e) => e.event === 'rebuild.auto');
      expect(said?.detail).toMatchObject({ level: 'age', reasons: ['its container is 31 days old, and this machine rebuilds each agent every 30 days'] });
    } finally { delete process.env.HATCHABOT_REBUILD_MAX_AGE_DAYS; }
  });

  it('on a server that keeps UTC the quiet hours are the household\'s: what the sweep does, the night the list gives, and the zone the page names (HB-2223)', async () => {
    vi.stubEnv('TZ', 'UTC'); // Ubuntu Server's own zone
    vi.stubEnv('HATCHABOT_TIMEZONE', 'America/Toronto');
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const b = await box();
    b.agent('aged');
    b.provider.infoOverride.set('docker://aged', { onAgentNetwork: true, containerCreatedAt: '2026-11-01T12:00:00.000Z' });
    b.provider.execShell = async () => ({ code: 0, stdout: '', stderr: '' }); // its conversations: none, so idle
    const listed = (await b.f.inject({ method: 'GET', url: '/v1/agents', headers: H })).json() as { id: string; rebuildDueAt?: string }[];
    expect(listed.find((a) => a.id === 'aged')!.rebuildDueAt).toBe('2026-12-02T08:00:00.000Z'); // thirty days on, 03:00 there
    expect((await b.f.inject({ method: 'GET', url: '/v1/rebuild-policy', headers: H })).json()).toMatchObject({ quietHours: '3-5', quietZone: 'America/Toronto' });
    const sweep = b.routes.services.lifecycle.rebuilds.rebuildSweep;
    expect(await sweep(new Date('2026-12-28T03:30:00Z'))).toEqual([]); // 22:30 there: people still write to it
    expect(await sweep(new Date('2026-12-28T08:30:00Z'))).toEqual(['aged']); // 03:30 there
    await b.rebuildsEnded(['aged'], ['aged']);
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
    const sweep = b.routes.services.lifecycle.rebuilds.rebuildSweep;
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
    const sweep = b.routes.services.lifecycle.rebuilds.rebuildSweep;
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
    const sweep = b.routes.services.lifecycle.rebuilds.rebuildSweep;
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

afterEach(async () => {
  vi.unstubAllEnvs();
  setStepHookForTests(undefined);
  for (const w of worlds.splice(0)) await w.f.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('rebuilds (audit #092, #094, #095)', () => {
  it('a rebuild refused at render time keeps the agent running and its operation failed, not "Rebuilt"', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    w.store.insertAIProfile({ id: 'p2', ownerId: w.owner, name: 'No key yet', vendor: 'anthropic', kind: 'api_key', model: 'claude-sonnet-4-6', secretRef: 'ai/not-stored', createdAt: 'now' });
    w.store.setAgentAIProfile(id, 'p2');
    const res = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/rebuild`, headers: as() });
    expect(res.statusCode).toBe(202);
    await vi.waitFor(() => expect(['failed', 'succeeded']).toContain(w.store.listOperations([id])[0]?.status));
    expect(w.store.listOperations([id])[0]).toMatchObject({ kind: 'rebuild', status: 'failed', outcome: expect.stringMatching(/^Not rebuilt: .*It keeps running as it was\.$/) });
    expect(w.store.getAgent(id)?.state).toBe('RUNNING');
  });

  it('a render refusal cannot restore a different container that took the predecessor name', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    w.store.insertAIProfile({ id: 'p2', ownerId: w.owner, name: 'No key yet', vendor: 'anthropic', kind: 'api_key', model: 'claude-sonnet-4-6', secretRef: 'ai/not-stored', createdAt: 'now' });
    w.store.setAgentAIProfile(id, 'p2');
    const read = w.secrets.get.bind(w.secrets);
    let swapped = false;
    vi.spyOn(w.secrets, 'get').mockImplementation(async key => {
      if (!swapped && key === 'ai/not-stored' && w.store.getAgent(id)?.state === 'REBUILDING') {
        swapped = true;
        const other = await w.provider.provision(w.provider.lastSpec!);
        await w.provider.start(other.runtimeRef);
      }
      return read(key);
    });
    const reply = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/rebuild`, headers: as() });
    expect(reply.statusCode).toBe(202);
    await vi.waitFor(() => expect(w.store.listOperations([id])[0]?.status).toBe('failed'));
    expect(swapped).toBe(true);
    expect(w.store.getAgent(id)).toMatchObject({ state: 'FAILED', rebuildOnStart: expect.any(String) });
    expect(w.store.listOperations([id])[0]?.outcome).toMatch(/Try again rebuilds/);
  });

  it('a source edited during a slow build: the model the container was seeded with is recorded, and the edit stays pending', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    const ref = w.store.getAgent(id)!.runtimeRef!;
    const deps = { store: w.store, operations: quietOperations(w.store), opsDoor: NO_OPS_DOOR, secrets: w.secrets, channel: w.channel, provider: w.provider, sleep: async () => {} };
    await w.provider.provision(await buildRuntimeSpec(deps, id));
    recordApplied(w.store, id);
    const provision = w.provider.provision.bind(w.provider);
    let entered!: () => void, go!: () => void;
    const inProvision = new Promise<void>((r) => { entered = r; });
    const gate = new Promise<void>((r) => { go = r; });
    w.provider.provision = async (spec) => { entered(); await gate; return provision(spec); };
    const rebuilding = rebuildAgent(deps, id);
    await inProvision;
    const edit = await w.f.inject({ method: 'PATCH', url: '/v1/ai-profiles/p1', headers: as(), payload: { model: 'claude-sonnet-4-6' } });
    expect(edit.statusCode).toBe(200);
    go();
    await rebuilding;
    expect(w.provider.runtimes.get(ref)!.spec.workspace.configPatch.model).toBe('claude-opus-4-8');
    expect(w.store.getAgent(id)?.appliedModel).toBe('claude-opus-4-8');
    expect(w.store.getAIProfile('p1')?.model).toBe('claude-sonnet-4-6'); // wanted, not yet applied
  });

  it('the automatic sweep leaves an agent its owner stopped while it read the activity', async () => {
    vi.stubEnv('HATCHABOT_REBUILD_POLICY', 'required-only');
    const w = await world();
    const id = await seedRunningAgent(w);
    const ref = w.store.getAgent(id)!.runtimeRef!;
    w.provider.infoOverride.set(ref, { onAgentNetwork: false }); // a required rebuild is due
    let entered!: () => void, go!: () => void, first = true;
    const reading = new Promise<void>((r) => { entered = r; });
    const gate = new Promise<void>((r) => { go = r; });
    const shell = w.provider.execShell.bind(w.provider);
    w.provider.execShell = async (r, script, opts) => {
      if (first) { first = false; entered(); await gate; return { code: 0, stdout: '{}', stderr: '' }; }
      return shell(r, script, opts);
    };
    const sweeping = w.routes!.services.lifecycle.rebuilds.rebuildSweep();
    await reading;
    expect((await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/stop`, headers: as() })).statusCode).toBe(200);
    go();
    expect(await sweeping).toEqual([]);
    await new Promise((r) => setTimeout(r, 30));
    expect(w.store.listOperations([id]).filter((o) => o.kind === 'rebuild')).toEqual([]);
    expect(w.store.getAgent(id)?.state).toBe('STOPPED');
    expect((await w.provider.status(ref)).phase).toBe('stopped');
  });
});

describe('when a running container is first rebuilt for its age (HB-1611)', () => {
  const env = (more: Record<string, string> = {}) => ({ HATCHABOT_REBUILD_POLICY: 'auto', HATCHABOT_REBUILD_MAX_AGE_DAYS: '30', ...more });
  it('is the start of the first quiet hours at or after the moment its age reaches the limit, when the sweep can act', () => {
    const made = new Date(2026, 9, 1, 14, 0).toISOString();
    const aged = Date.parse(made) + 30 * 86_400_000;
    const due = new Date(rebuildDueAt(made, env(), '3-5')!);
    expect(overdueByAge(made, due, 30)).toBe(true);
    expect(overdueByAge(made, new Date(aged - 1), 30)).toBe(false);
    expect(inQuietHours(due, '3-5')).toBe(true);
    expect([due.getHours(), due.getMinutes()]).toEqual([3, 0]);
    // The first such hours: none between the age and this.
    expect(due.getTime() - aged).toBeGreaterThan(0);
    expect(due.getTime() - aged).toBeLessThan(86_400_000);
  });
  it('the first quiet hour: the moment itself inside them, else the next start, across midnight too', () => {
    const at = (d: number, h: number, m = 0) => new Date(2026, 11, d, h, m);
    expect(firstQuietAt(at(1, 3, 20), '3-5')).toEqual(at(1, 3, 20));
    expect(firstQuietAt(at(1, 14), '3-5')).toEqual(at(2, 3));
    expect(firstQuietAt(at(1, 2, 59), '3-5')).toEqual(at(1, 3));
    expect(firstQuietAt(at(1, 5), '3-5')).toEqual(at(2, 3));
    expect(firstQuietAt(at(1, 22, 10), '23-5')).toEqual(at(1, 23));
    expect(firstQuietAt(at(2, 1), '23-5')).toEqual(at(2, 1));
  });
  it('they start by the household\'s clocks, on the nights they change too (HB-2223)', () => {
    const next = (from: string, spec = '3-5', zone = 'America/Toronto') => firstQuietAt(new Date(from), spec, zone).toISOString();
    expect(next('2026-12-27T19:00:00Z')).toBe('2026-12-28T08:00:00.000Z'); // from 14:00 there
    expect(next('2026-12-28T08:20:00Z')).toBe('2026-12-28T08:20:00.000Z'); // inside them
    expect(next('2027-03-13T19:00:00Z')).toBe('2027-03-14T07:00:00.000Z'); // spring: an hour sooner
    expect(next('2027-11-06T19:00:00Z')).toBe('2027-11-07T08:00:00.000Z'); // autumn: an hour later
    expect(next('2027-03-13T08:00:00Z', '2-3')).toBe('2027-03-15T06:00:00.000Z'); // no 02:00 on the spring night: the night after
    expect(next('2026-12-27T19:10:00Z', '3-5', 'Asia/Kolkata')).toBe('2026-12-27T21:30:00.000Z'); // half an hour off UTC's hours
  });
  it('is none under the manual policy, with no limit, or when the container\'s age is not known', () => {
    const made = new Date(2026, 9, 1, 14, 0).toISOString();
    expect(rebuildDueAt(made, env({ HATCHABOT_REBUILD_POLICY: 'manual' }))).toBeUndefined();
    expect(rebuildDueAt(made, env({ HATCHABOT_REBUILD_MAX_AGE_DAYS: '0' }))).toBeUndefined();
    expect(rebuildDueAt(undefined, env())).toBeUndefined();
    expect(rebuildDueAt('not a date', env())).toBeUndefined();
  });
});

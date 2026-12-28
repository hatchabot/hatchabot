import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { testWorld } from './helpers/testWorld.js';
import './support/world.js';
import { until } from './helpers/until.js';

/**
 * The household's zone set (or the machine's put right) once its agents are
 * made: what HATCHABOT_TIMEZONE is for (HB-2193). A task with no zone of its
 * own runs by its container's clock, which only a build sets: "every day at
 * 8" went on at 03:00 with nothing to say so. Now the agent says it needs a
 * rebuild, and a task given no zone is made in the agents' zone.
 */
const OWNER = 'user-owner';
const H = { 'x-hatchabot-owner': OWNER };
const STILL_ON_UTC = 'its clock still runs on UTC, not America/Toronto; a rebuild changes it, and the hour of any task with no zone of its own';
afterEach(() => vi.unstubAllEnvs());

/** Kitchen Helper, made on a machine left on UTC with no zone set. */
async function onUtc() {
  vi.stubEnv('TZ', 'UTC'); // Ubuntu Server's own zone
  vi.stubEnv('HATCHABOT_TIMEZONE', undefined);
  vi.stubEnv('HATCHABOT_EMBED_DEFAULT', 'baked');
  vi.stubEnv('HATCHABOT_READY_POLL_MS', '1');
  vi.stubEnv('HATCHABOT_READY_TIMEOUT_MS', '5000');
  const { store, secrets, provider, f, register } = testWorld();
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'openai', kind: 'api_key', model: 'gpt-5', secretRef: 'ai/p1', createdAt: 'now' });
  await secrets.put('ai/p1', ['made', 'up'].join('-'));
  const routes = await register();
  onTestFinished(() => routes.stop());
  const made = await f.inject({ method: 'POST', url: '/v1/agents', headers: H, payload: { name: 'Kitchen Helper', aiProfileId: 'p1', hostId: 'h1', telegram: false } });
  expect(made.statusCode, made.body).toBe(202);
  const id = made.json().id as string;
  await until('Kitchen Helper to be running', () => store.getAgent(id)?.state === 'RUNNING');
  expect(provider.lastSpec!.env!.TZ).toBe('UTC');
  const rebuild = async () => (await f.inject({ method: 'GET', url: '/v1/agents', headers: H })).json().find((a: { id: string }) => a.id === id).rebuild;
  const giveOwnZone = async (zone: string) => {
    await secrets.put(`env/${id}/TZ`, zone);
    store.insertAgentEnv({ id: 'env-tz', agentId: id, name: 'TZ', secretRef: `env/${id}/TZ`, createdAt: 'now' });
  };
  provider.execResponses.set('cron add', { code: 0, stdout: '{"id":"job-1"}', stderr: '' });
  const addTask = async (task: Record<string, unknown>) => {
    provider.execLog.length = 0;
    const res = await f.inject({ method: 'POST', url: `/v1/agents/${id}/crons`, headers: H, payload: { name: 'Breakfast list', message: 'What is there to eat?', ...task } });
    expect(res.statusCode, res.body).toBe(201);
    const argv = provider.execLog.find((a) => a[0] === 'cron' && a[1] === 'add')!;
    return { answer: res.json(), zone: argv.includes('--tz') ? argv[argv.indexOf('--tz') + 1] : undefined };
  };
  return { store, provider, f, routes, id, rebuild, giveOwnZone, addTask };
}

describe('the household\'s zone set after its agents were made', () => {
  it('an agent whose clock is still on the old zone says it needs a rebuild, until one is made', async () => {
    const w = await onUtc();
    expect(await w.rebuild()).toBeUndefined();

    vi.stubEnv('HATCHABOT_TIMEZONE', 'America/Toronto');
    // The pass that tells running agents the zone sets no container's clock.
    await w.routes.services.schedules.sweeps.retargetCronSweep();
    expect(w.provider.execLog).toContainEqual(['config', 'set', 'agents.defaults.userTimezone', 'America/Toronto']);
    expect(await w.rebuild()).toEqual({ level: 'recommended', reasons: [STILL_ON_UTC] });

    const went = await w.f.inject({ method: 'POST', url: `/v1/agents/${w.id}/rebuild`, headers: H, payload: {} });
    expect(went.statusCode, went.body).toBeLessThan(300);
    await until('its new container', () => w.provider.lastSpec!.env!.TZ === 'America/Toronto' && w.store.getAgent(w.id)?.state === 'RUNNING');
    expect(await w.rebuild()).toBeUndefined();
  });

  it('an agent whose owner gave it a TZ of its own is not told', async () => {
    const w = await onUtc();
    await w.giveOwnZone('UTC');
    vi.stubEnv('HATCHABOT_TIMEZONE', 'America/Toronto');
    expect(await w.rebuild()).toBeUndefined();
  });
});

describe('a new task given no zone', () => {
  it('is made in the agents\' zone, and the answer says which', async () => {
    const w = await onUtc();
    vi.stubEnv('HATCHABOT_TIMEZONE', 'America/Toronto');
    for (const none of [{}, { tz: '' }]) {
      const made = await w.addTask({ cron: '0 8 * * *', ...none });
      expect(made).toEqual({ answer: { created: true, id: 'job-1', tz: 'America/Toronto' }, zone: 'America/Toronto' });
    }
  });

  it('keeps the zone it is given; one that repeats every so many minutes has none', async () => {
    const w = await onUtc();
    vi.stubEnv('HATCHABOT_TIMEZONE', 'America/Toronto');
    expect(await w.addTask({ cron: '0 8 * * *', tz: 'Europe/Paris' })).toEqual({ answer: { created: true, id: 'job-1', tz: 'Europe/Paris' }, zone: 'Europe/Paris' });
    expect(await w.addTask({ everyMinutes: 30 })).toEqual({ answer: { created: true, id: 'job-1' }, zone: undefined });
  });

  it('runs by the agent\'s own TZ when its owner gave it one', async () => {
    const w = await onUtc();
    await w.giveOwnZone('Asia/Tokyo');
    vi.stubEnv('HATCHABOT_TIMEZONE', 'America/Toronto');
    expect(await w.addTask({ cron: '0 8 * * *' })).toEqual({ answer: { created: true, id: 'job-1' }, zone: undefined });
  });
});

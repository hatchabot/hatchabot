import { provisionRunning } from './helpers/provisionRunning.js';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import Database from 'better-sqlite3';
import { Store } from '../src/store/store.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { fullDisk } from './helpers/fullDisk.js';
import { testWorld } from './helpers/testWorld.js';
import { listCrons, setCronEnabled, runCronNow, deleteCron, CronSystemOwnedError, cronShapeOk } from '../src/orchestrator/schedules/crons.js';
import { msToEvery } from '../src/domain/newTask.js';
import { until } from './helpers/until.js';
import { quietOperations } from './helpers/quietOperations.js';

/**
 * Scheduled tasks are driven entirely through the in-container `openclaw cron`
 * CLI (via provider.exec), so the MockProvider's execResponses stand in for the
 * gateway. CRON_JSON is the real `cron list --json` shape (2026.6.11).
 */

const OWNER = 'user-owner';
const as = { 'x-hatchabot-owner': OWNER };

const CRON_JSON = JSON.stringify({
  jobs: [
    {
      id: 'job-1', name: 'Morning scan', description: 'Weekday 9am scan',
      enabled: true, agentId: 'kitchen',
      schedule: { kind: 'cron', expr: '0 9 * * 1-5', tz: 'America/Toronto' },
      payload: { kind: 'agentTurn', message: 'Do the scan' },
    },
    {
      id: 'job-2', name: 'Hourly shell', enabled: false,
      schedule: { kind: 'every', every_ms: 3600000 },
      payload: { kind: 'command', command: 'echo hi' },
    },
  ],
});

async function seedRuntime(p: MockProvider, slug = 'kitchen', agentId = 'a1') {
  const { runtimeRef } = await provisionRunning(p, {
    agentId, slug,
    workspace: { files: {}, configPatch: { agentId: slug, authMode: 'api-key' } },
    env: {},
  } as any);
  return runtimeRef;
}

/** A short synthetic Telegram ID. */
const TG_ID = '501';

describe('crons helpers', () => {
  it('a cron expression a gateway could run passes the shape check, one it could not is caught (HB-1018)', () => {
    for (const ok of ['0 8 * * 1-5', '*/15 9-17 * * MON-FRI', '0 0 1,15 * *', '30 8 * * 0', '0 30 8 * * 1-5', '0 0 12 L * ? 2027', '0 9 * * 5#3', '@annually', ' 0 8 * * * ',
      // Every nickname croner takes, any case; steps as croner reads them (parseInt), zero-padded too.
      '@yearly', '@monthly', '@weekly', '@daily', '@midnight', '@MIDNIGHT', '@hourly', '*/05 * * * *', '0 */05 * * *', '1-10/02 * * * *',
      // A step ending in L or #n, as croner runs it.
      '0 8 * * */2#1', '0 8 */2L * *', '0 8 * * 1-5/2#3', '0 8 1-15/2L * *']) {
      expect(cronShapeOk(ok), ok).toBe(true);
    }
    for (const bad of ['every weekday', '0 8 * *', '60 8 * * *', '0 24 * * *', '0 8 32 * *', '0 8 * 13 *', '0 8 * * 8', '0 8 * * 1-', '0 8 */0 * *', '0 8 1/2/3 * *', '0 8 ; * *', '0 8 1,,2 * *', '1 2 3 4 5 6 7 8', '@reboot', '*/00 * * * *', '0 8 * * */0#1', '0 8 */L * *']) {
      expect(cronShapeOk(bad), bad).toBe(false);
    }
  });

  it('listCrons parses the openclaw cron list --json shape', async () => {
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    p.execResponses.set('cron list', { code: 0, stdout: CRON_JSON, stderr: '' });
    const crons = await listCrons(p, ref, 'kitchen');
    expect(crons).toHaveLength(2);
    expect(crons[0]).toMatchObject({
      id: 'job-1', name: 'Morning scan', enabled: true, scheduleKind: 'cron',
      scheduleExpr: '0 9 * * 1-5', scheduleTz: 'America/Toronto',
      payloadKind: 'agentTurn', message: 'Do the scan',
    });
    expect(crons[1]).toMatchObject({ id: 'job-2', enabled: false, scheduleKind: 'every', everyMs: 3600000, message: 'echo hi' });
    // Filters to this agent, includes disabled jobs.
    expect(p.execLog).toContainEqual(['cron', 'list', '--agent', 'kitchen', '--all', '--json']);
  });

  it('a one-shot task keeps its time whether the gateway gives epoch ms or an ISO string (#61)', async () => {
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    const at = Date.UTC(2026, 10, 3, 14, 30);
    p.execResponses.set('cron list', { code: 0, stderr: '', stdout: JSON.stringify({ jobs: [
      { id: 'o1', name: 'iso', enabled: true, schedule: { kind: 'at', at: new Date(at).toISOString() }, payload: { kind: 'agentTurn', message: 'm' } },
      { id: 'o2', name: 'ms', enabled: true, schedule: { kind: 'at', at }, payload: { kind: 'agentTurn', message: 'm' } },
      { id: 'o3', name: 'ms string', enabled: true, schedule: { kind: 'at', at: String(at) }, payload: { kind: 'agentTurn', message: 'm' } },
      { id: 'o4', name: 'nonsense', enabled: true, schedule: { kind: 'at', at: 'soon' }, payload: { kind: 'agentTurn', message: 'm' } },
    ] }) });
    const crons = await listCrons(p, ref, 'kitchen');
    expect(crons.map((c) => c.atMs)).toEqual([at, at, at, undefined]);
  });

  it('listCrons says it could not read the list — never "no tasks" (2026-09-23)', async () => {
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    p.execResponses.set('cron list', { code: 1, stdout: '', stderr: 'gateway down' });
    await expect(listCrons(p, ref, 'kitchen')).rejects.toThrow(/cron list failed/);
    p.execResponses.set('cron list', { code: 0, stdout: 'not json', stderr: '' });
    await expect(listCrons(p, ref, 'kitchen')).rejects.toThrow(/JSON/);
    p.execResponses.set('cron list', { code: 0, stdout: '{"jobs":[]}', stderr: '' });
    expect(await listCrons(p, ref, 'kitchen')).toEqual([]); // a real "none"
    // No list, or something in it that is not a task, is not "none" either (#60).
    p.execResponses.set('cron list', { code: 0, stdout: '{}', stderr: '' });
    await expect(listCrons(p, ref, 'kitchen')).rejects.toThrow(/no list/);
    p.execResponses.set('cron list', { code: 0, stdout: '{"jobs":{"id":"job-1"}}', stderr: '' });
    await expect(listCrons(p, ref, 'kitchen')).rejects.toThrow(/no list/);
    p.execResponses.set('cron list', { code: 0, stdout: '{"jobs":[{"id":"job-1"},null]}', stderr: '' });
    await expect(listCrons(p, ref, 'kitchen')).rejects.toThrow(/no id/);
    p.execResponses.set('cron list', { code: 0, stdout: '{"jobs":[{"name":"x"}]}', stderr: '' });
    await expect(listCrons(p, ref, 'kitchen')).rejects.toThrow(/no id/);
  });

  it('GET …/crons answers 503 with a try-again, not an empty list, when the gateway hiccups', async () => {
    const { provider, f } = await world();
    provider.execResponses.set('cron list', { code: 1, stdout: '', stderr: 'gateway down' });
    const res = await f.inject({ method: 'GET', url: '/v1/agents/a1/crons', headers: as });
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toMatch(/try again/);
  });

  it('mutators pass the right argv and report success by exit code', async () => {
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    expect(await setCronEnabled(p, ref, 'job-1', false)).toBe(true);
    expect(await runCronNow(p, ref, 'job-1')).toBe(true);
    expect(await deleteCron(p, ref, 'job-1')).toBe(true);
    expect(p.execLog).toContainEqual(['cron', 'disable', 'job-1']);
    expect(p.execLog).toContainEqual(['cron', 'run', 'job-1']);
    expect(p.execLog).toContainEqual(['cron', 'rm', 'job-1']);
    p.execResponses.set('cron rm', { code: 3, stdout: '', stderr: 'no such job' });
    expect(await deleteCron(p, ref, 'missing')).toBe(false);
  });
});

async function world(state = 'RUNNING') {
  const { store, secrets, provider, f, register } = testWorld();
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
  const runtimeRef = await seedRuntime(provider);
  if (state !== 'RUNNING') await provider.stop(runtimeRef);
  store.insertAgent({ id: 'a1', ownerId: OWNER, name: 'Kitchen', slug: 'kitchen', state: state as any, aiProfileId: 'p1', hostId: 'h1', runtimeRef, persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
  const routes = await register({ channel: { pool: { availableCount: () => 0 }, release: async () => {} } as any });
  return { store, provider, f, routes };
}

describe('template tasks still waiting (HB-0231)', () => {
  const PARKED = { name: 'Weekly menu', message: 'Plan next week\'s dinners', cron: '0 9 * * 1', tz: 'UTC' };

  it('the Tasks list shows them with why, and Try again adds them', async () => {
    const { store, provider, f } = await world();
    provider.execResponses.set('cron list', { code: 0, stdout: CRON_JSON, stderr: '' });
    store.setPendingSchedules('a1', [{ ...PARKED, why: 'the agent refused it: gateway busy' }]);
    const list = await f.inject({ method: 'GET', url: '/v1/agents/a1/crons', headers: as });
    expect(list.statusCode).toBe(200);
    expect(list.json().waiting).toEqual([{ name: 'Weekly menu', message: PARKED.message, cron: '0 9 * * 1', tz: 'UTC', why: 'the agent refused it: gateway busy' }]);
    provider.execResponses.set('cron add', { code: 1, stdout: '', stderr: 'gateway restarting' });
    const again = await f.inject({ method: 'POST', url: '/v1/agents/a1/crons/waiting', headers: as, payload: {} });
    expect(again.statusCode).toBe(200);
    expect(again.json().waiting[0].why).toMatch(/gateway restarting/);
    provider.execResponses.set('cron add', { code: 0, stdout: '{"id":"menu-1"}', stderr: '' });
    const added = await f.inject({ method: 'POST', url: '/v1/agents/a1/crons/waiting', headers: as, payload: {} });
    expect(added.json()).toEqual({ waiting: [] });
    expect(provider.execLog.filter((c) => c[0] === 'cron' && c[1] === 'add' && c.includes('Weekly menu'))).toHaveLength(2);
    expect((await f.inject({ method: 'GET', url: '/v1/agents/a1/crons', headers: as })).json().waiting).toEqual([]);
  });

  it('Start adds them once the agent answers, with no rebuild', async () => {
    const { store, provider, f } = await world('STOPPED');
    provider.execResponses.set('cron list', { code: 0, stdout: CRON_JSON, stderr: '' });
    provider.execResponses.set('cron add', { code: 0, stdout: '{"id":"menu-1"}', stderr: '' });
    store.setPendingSchedules('a1', [PARKED]);
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/start', headers: as });
    expect(res.statusCode, res.body).toBe(200);
    await until('the waiting task added once the agent answered', () => store.getPendingSchedules('a1').length === 0);
    expect(store.getPendingSchedules('a1')).toEqual([]);
    expect(provider.execLog.some((c) => c[0] === 'cron' && c[1] === 'add' && c.includes('Weekly menu'))).toBe(true);
  });

  it('Try again needs the agent running, and is the owner\'s', async () => {
    const { store, f } = await world('STOPPED');
    store.setPendingSchedules('a1', [PARKED]);
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a1/crons/waiting', headers: as, payload: {} })).statusCode).toBe(409);
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a1/crons/waiting', headers: { 'x-hatchabot-owner': 'someone-else' }, payload: {} })).statusCode).toBe(404);
  });
});

describe('cron routes', () => {
  it('GET lists crons for a RUNNING agent', async () => {
    const { provider, f } = await world();
    provider.execResponses.set('cron list', { code: 0, stdout: CRON_JSON, stderr: '' });
    const res = await f.inject({ method: 'GET', url: '/v1/agents/a1/crons', headers: as });
    expect(res.statusCode).toBe(200);
    expect(res.json().crons).toHaveLength(2);
  });

  it('409s when the agent is not RUNNING', async () => {
    const { f } = await world('STOPPED');
    const res = await f.inject({ method: 'GET', url: '/v1/agents/a1/crons', headers: as });
    expect(res.statusCode).toBe(409);
  });

  it('PATCH enable/disable toggles the task', async () => {
    const { provider, f } = await world();
    const res = await f.inject({ method: 'PATCH', url: '/v1/agents/a1/crons/job-1', headers: as, payload: { enabled: false } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, enabled: false });
    expect(provider.execLog).toContainEqual(['cron', 'disable', 'job-1']);
  });

  it('PATCH with new fields changes the task in place — its recipient and session are not touched (2026-10-10)', async () => {
    const { provider, f } = await world();
    provider.execResponses.set('cron list', { code: 0, stdout: CRON_JSON, stderr: '' });
    const res = await f.inject({
      method: 'PATCH', url: '/v1/agents/a1/crons/job-1', headers: as,
      payload: { name: 'Morning scan 2', message: 'Do the longer scan', cron: '30 9 * * 1-5', tz: 'Europe/Lisbon' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, edited: true });
    expect(provider.execLog).toContainEqual(['cron', 'edit', 'job-1', '--name', 'Morning scan 2', '--message', 'Do the longer scan', '--cron', '30 9 * * 1-5', '--tz', 'Europe/Lisbon']);
    // Not re-created: a new task got the owner's chat, moving one that posted to a member or a group.
    expect(provider.execLog.some((c) => c[0] === 'cron' && (c[1] === 'add' || c[1] === 'rm'))).toBe(false);
    const edit = provider.execLog.find((c) => c[1] === 'edit')!;
    expect(edit.some((a) => /^--(channel|to|session|session-key|announce|no-deliver)$/.test(a))).toBe(false);
    // An interval, alone.
    await f.inject({ method: 'PATCH', url: '/v1/agents/a1/crons/job-1', headers: as, payload: { everyMinutes: 1.5 } });
    expect(provider.execLog).toContainEqual(['cron', 'edit', 'job-1', '--every', '90s']);
  });

  it('PATCH edit: only a task of this agent, never a shell-command task, and never two schedules', async () => {
    const { provider, f } = await world();
    provider.execResponses.set('cron list', { code: 0, stdout: CRON_JSON, stderr: '' });
    const gone = await f.inject({ method: 'PATCH', url: '/v1/agents/a1/crons/job-elsewhere', headers: as, payload: { name: 'x' } });
    expect(gone.statusCode).toBe(404);
    const shell = await f.inject({ method: 'PATCH', url: '/v1/agents/a1/crons/job-2', headers: as, payload: { message: 'hi' } });
    expect(shell.statusCode).toBe(409);
    const both = await f.inject({ method: 'PATCH', url: '/v1/agents/a1/crons/job-1', headers: as, payload: { cron: '0 8 * * *', everyMinutes: 5 } });
    expect(both.statusCode).toBe(400);
    expect(provider.execLog.some((c) => c[1] === 'edit')).toBe(false);
    provider.execResponses.set('cron edit', { code: 1, stdout: '', stderr: 'bad expression' });
    const bad = await f.inject({ method: 'PATCH', url: '/v1/agents/a1/crons/job-1', headers: as, payload: { cron: '0 99 * * *' } });
    expect(bad.statusCode).toBe(502);
    expect(bad.json().error).toContain('bad expression');
  });

  it('PATCH with an edit and enabled: false does both (A18)', async () => {
    const { provider, f } = await world();
    provider.execResponses.set('cron list', { code: 0, stdout: CRON_JSON, stderr: '' });
    const res = await f.inject({ method: 'PATCH', url: '/v1/agents/a1/crons/job-1', headers: as, payload: { name: 'Quiet scan', enabled: false } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, edited: true, enabled: false });
    expect(provider.execLog).toContainEqual(['cron', 'edit', 'job-1', '--name', 'Quiet scan']);
    expect(provider.execLog).toContainEqual(['cron', 'disable', 'job-1']);
    const odd = await f.inject({ method: 'PATCH', url: '/v1/agents/a1/crons/job-1', headers: as, payload: { name: 'x', enabled: 'no' } });
    expect(odd.statusCode).toBe(400);
  });

  it('a main-session reminder shows its text, and its edit keeps it a system event (HB-0286)', async () => {
    const { provider, f } = await world();
    provider.execResponses.set('cron list', { code: 0, stderr: '', stdout: JSON.stringify({ jobs: [
      { id: 'job-r', name: 'Water the plants', enabled: true, sessionTarget: 'main', schedule: { kind: 'every', everyMs: 3_600_000 }, payload: { kind: 'systemEvent', text: 'Water the plants' } },
    ] }) });
    const list = await f.inject({ method: 'GET', url: '/v1/agents/a1/crons', headers: as });
    expect(list.json().crons[0]).toMatchObject({ payloadKind: 'systemEvent', message: 'Water the plants' });
    const res = await f.inject({ method: 'PATCH', url: '/v1/agents/a1/crons/job-r', headers: as, payload: { message: 'Water the ferns' } });
    expect(res.statusCode).toBe(200);
    expect(provider.execLog.at(-1)).toEqual(['cron', 'edit', 'job-r', '--system-event', 'Water the ferns']);
  });

  it('PATCH with a blank timezone clears the task\'s zone; on a task with none it changes nothing (HB-0366)', async () => {
    const { provider, f } = await world();
    provider.execResponses.set('cron list', { code: 0, stdout: CRON_JSON, stderr: '' });
    const res = await f.inject({ method: 'PATCH', url: '/v1/agents/a1/crons/job-1', headers: as, payload: { tz: '' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, edited: true });
    // `cron edit --tz ''` is "no zone given": the schedule goes to the gateway without one.
    expect(provider.execLog.some((c) => c[1] === 'edit')).toBe(false);
    const call = provider.execLog.at(-1)!;
    expect(call.slice(0, 4)).toEqual(['gateway', 'call', 'cron.update', '--params']);
    expect(JSON.parse(call[4]!)).toEqual({ id: 'job-1', patch: { schedule: { kind: 'cron', expr: '0 9 * * 1-5' } } });
    // With a new expression too: name and expression go through `cron edit`,
    // then the schedule (no zone) to the gateway.
    await f.inject({ method: 'PATCH', url: '/v1/agents/a1/crons/job-1', headers: as, payload: { name: 'Scan', cron: '0 7 * * *', tz: ' ' } });
    expect(provider.execLog.at(-2)).toEqual(['cron', 'edit', 'job-1', '--name', 'Scan', '--cron', '0 7 * * *']);
    expect(JSON.parse(provider.execLog.at(-1)![4]!)).toEqual({ id: 'job-1', patch: { schedule: { kind: 'cron', expr: '0 7 * * *' } } });
    // A gateway that refuses is reported, not called done.
    provider.execResponses.set('gateway call', { code: 1, stdout: '', stderr: 'invalid cron.update params' });
    const refused = await f.inject({ method: 'PATCH', url: '/v1/agents/a1/crons/job-1', headers: as, payload: { tz: '' } });
    expect(refused.statusCode).toBe(502);
    // Refused after a change with a new expression: the expression was saved
    // (in its old zone), and only the zone is reported as not cleared.
    const partial = await f.inject({ method: 'PATCH', url: '/v1/agents/a1/crons/job-1', headers: as, payload: { name: 'Scan', cron: '0 7 * * *', tz: '' } });
    expect(partial.statusCode).toBe(502);
    expect(provider.execLog.at(-2)).toEqual(['cron', 'edit', 'job-1', '--name', 'Scan', '--cron', '0 7 * * *']);
    expect(JSON.stringify(partial.json())).toMatch(/timezone could not be cleared/);
    provider.execResponses.delete('gateway call');
    // A task with no zone: nothing to clear, and nothing is called.
    provider.execResponses.set('cron list', { code: 0, stderr: '', stdout: JSON.stringify({ jobs: [
      { id: 'job-u', name: 'Unzoned', enabled: true, schedule: { kind: 'cron', expr: '0 9 * * *' }, payload: { kind: 'agentTurn', message: 'scan' } },
    ] }) });
    const before = provider.execLog.length;
    const none = await f.inject({ method: 'PATCH', url: '/v1/agents/a1/crons/job-u', headers: as, payload: { tz: '' } });
    expect(none.statusCode).toBe(200);
    expect(none.json()).toMatchObject({ ok: true, edited: false });
    expect(provider.execLog.slice(before).some((c) => c[0] === 'gateway' || c[1] === 'edit')).toBe(false);
  });

  it('PATCH rejects a missing enabled flag', async () => {
    const { f } = await world();
    const res = await f.inject({ method: 'PATCH', url: '/v1/agents/a1/crons/job-1', headers: as, payload: {} });
    expect(res.statusCode).toBe(400);
  });

  it('POST run triggers a test fire', async () => {
    const { provider, f } = await world();
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/crons/job-1/run', headers: as, payload: {} });
    expect(res.statusCode).toBe(200);
    expect(provider.execLog).toContainEqual(['cron', 'run', 'job-1']);
  });

  it('DELETE removes a task', async () => {
    const { provider, f } = await world();
    const res = await f.inject({ method: 'DELETE', url: '/v1/agents/a1/crons/job-1', headers: as });
    expect(res.statusCode).toBe(200);
    expect(provider.execLog).toContainEqual(['cron', 'rm', 'job-1']);
  });

  it('502s when the cron CLI reports failure (delete / run / enable each)', async () => {
    const { provider, f } = await world();
    provider.execResponses.set('cron rm', { code: 2, stdout: '', stderr: 'no such job' });
    provider.execResponses.set('cron run', { code: 2, stdout: '', stderr: 'no such job' });
    provider.execResponses.set('cron disable', { code: 2, stdout: '', stderr: 'no such job' });
    const rm = await f.inject({ method: 'DELETE', url: '/v1/agents/a1/crons/nope', headers: as });
    expect(rm.statusCode).toBe(502);
    const run = await f.inject({ method: 'POST', url: '/v1/agents/a1/crons/nope/run', headers: as, payload: {} });
    expect(run.statusCode).toBe(502);
    const patch = await f.inject({ method: 'PATCH', url: '/v1/agents/a1/crons/nope', headers: as, payload: { enabled: false } });
    expect(patch.statusCode).toBe(502);
  });

  it('404s for an agent the caller does not own', async () => {
    const { f } = await world();
    const res = await f.inject({ method: 'GET', url: '/v1/agents/a1/crons', headers: { 'x-hatchabot-owner': 'someone-else' } });
    expect(res.statusCode).toBe(404);
  });
});

describe('POST /v1/agents/:id/crons (create — the verb no interface had)', () => {
  const as = { 'x-hatchabot-owner': 'user-owner' };
  it('creates a cron job with expression, tz, and announce delivery', async () => {
    const { provider, f, store } = await world();
    // Announcing needs somewhere to post: this agent has a Telegram bot.
    store.insertChannel({ id: 'c1', agentId: 'a1', kind: 'telegram', accountId: 'kitchenbot', secretRef: 'channel/a1/bot-token', deepLink: 'https://t.me/kitchenbot', createdAt: 'now' });
    // …and the owner's Telegram id to post to (2026.9 refuses a delivery that names no one).
    store.insertMembership({ id: 'm-own', agentId: 'a1', userId: OWNER, role: 'owner', channelUserId: TG_ID, status: 'active' } as any);
    provider.execResponses.set('cron add', { code: 0, stdout: '{"id":"job-9"}', stderr: '' });
    const res = await f.inject({
      method: 'POST', url: '/v1/agents/a1/crons', headers: as,
      payload: { name: 'Pre-market briefing', cron: '0 8 * * 1-5', tz: 'America/New_York', message: 'Post the pre-market briefing.' },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ created: true, id: 'job-9' });
    const call = provider.execLog.find((c) => c[0] === 'cron' && c[1] === 'add')!;
    expect(call).toContain('--cron'); expect(call).toContain('0 8 * * 1-5');
    expect(call).toContain('--tz'); expect(call).toContain('America/New_York');
    expect(call).toContain('--announce'); // a briefing that never posts is a no-op
    expect(call.join(' ')).toContain(`--channel telegram --to ${TG_ID}`);
    expect(call).toContain('--agent');
  });

  it('refuses while the agent is being moved or exported, like the other task changes (#65)', async () => {
    const { beginOperation } = await import('../src/orchestrator/coordination/operations.js');
    const { provider, f, store } = await world();
    beginOperation(quietOperations(store), 'migrate', 'a1', {});
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/crons', headers: as, payload: { name: 'x', message: 'y', everyMinutes: 60 } });
    expect(res.statusCode).toBe(409);
    expect(provider.execLog.some((c) => c[0] === 'cron' && c[1] === 'add')).toBe(false);
  });

  it('a task on a short nickname (@daily) is created and edited: its shape is the gateway\'s to judge (HB-1018)', async () => {
    const { provider, f } = await world();
    provider.execResponses.set('cron add', { code: 0, stdout: '{"id":"job-9"}', stderr: '' });
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/crons', headers: as, payload: { name: 'Daily note', message: 'Write the note.', cron: '@daily' } });
    expect(res.statusCode, res.body).toBe(201);
    const call = provider.execLog.find((c) => c[0] === 'cron' && c[1] === 'add')!;
    expect(call[call.indexOf('--cron') + 1]).toBe('@daily');
    // An empty one is still no schedule.
    const blank = await f.inject({ method: 'POST', url: '/v1/agents/a1/crons', headers: as, payload: { name: 'x', message: 'y', cron: '  ' } });
    expect(blank.statusCode).toBe(400);
    // An edit to one: its new expression goes to the gateway as given.
    provider.execResponses.set('cron list', { code: 0, stdout: CRON_JSON, stderr: '' });
    const edited = await f.inject({ method: 'PATCH', url: '/v1/agents/a1/crons/job-1', headers: as, payload: { cron: '@hourly' } });
    expect(edited.statusCode, edited.body).toBe(200);
    expect(provider.execLog.some((c) => c[1] === 'edit' && c.includes('@hourly'))).toBe(true);
  });

  it('refuses zero or two schedules, and surfaces CLI failure as 502', async () => {
    const { provider, f } = await world();
    const none = await f.inject({ method: 'POST', url: '/v1/agents/a1/crons', headers: as, payload: { name: 'x', message: 'y' } });
    expect(none.statusCode).toBe(400);
    const both = await f.inject({
      method: 'POST', url: '/v1/agents/a1/crons', headers: as,
      payload: { name: 'x', message: 'y', cron: '0 8 * * *', everyMinutes: 5 },
    });
    expect(both.statusCode).toBe(400);
    provider.execResponses.set('cron add', { code: 1, stdout: '', stderr: 'bad expression' });
    const bad = await f.inject({
      method: 'POST', url: '/v1/agents/a1/crons', headers: as,
      payload: { name: 'x', message: 'y', cron: '0 8 * * 1-5' },
    });
    expect(bad.statusCode).toBe(502);
    expect(bad.json().error).toContain('bad expression');
  });
});

describe('task run state and history (CLI regression groundwork)', () => {
  it('list keeps what the scheduler knows about each task\'s runs', async () => {
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    p.execResponses.set('cron list', { code: 0, stderr: '', stdout: JSON.stringify({ jobs: [{
      id: 'j', name: 'brief', enabled: true, schedule: { kind: 'every', everyMs: 60000 }, payload: { kind: 'agentTurn', message: 'm' },
      state: { nextRunAtMs: 2000, lastRunAtMs: 1000, lastRunStatus: 'ok', lastDurationMs: 1450, consecutiveErrors: 0, lastDelivered: true },
    }] }) });
    expect((await listCrons(p, ref, 'kitchen'))[0]).toMatchObject({
      nextRunAtMs: 2000, lastRunAtMs: 1000, lastStatus: 'ok', lastDurationMs: 1450, consecutiveErrors: 0, lastDelivered: true,
    });
  });

  it('GET …/runs returns the finished runs newest first, with what each produced', async () => {
    const { provider, f } = await world();
    provider.execResponses.set('cron runs', { code: 0, stderr: '', stdout: 'banner line\n' + JSON.stringify({ entries: [
      { action: 'finished', status: 'ok', summary: 'older', runAtMs: 100, durationMs: 5 },
      { action: 'started', runAtMs: 300 },
      { action: 'finished', status: 'error', error: 'boom', runAtMs: 200 },
    ] }) });
    const res = await f.inject({ method: 'GET', url: '/v1/agents/a1/crons/job-1/runs?limit=5', headers: as });
    expect(res.statusCode).toBe(200);
    expect(res.json().runs.map((r: any) => [r.runAtMs, r.status])).toEqual([[200, 'error'], [100, 'ok']]);
    expect(provider.execLog).toContainEqual(['cron', 'runs', '--id', 'job-1', '--limit', '5']);
  });

  it('GET …/runs says the runs could not be read — never "it has not run yet" (#59)', async () => {
    const { provider, f } = await world();
    for (const bad of [{ code: 1, stdout: '', stderr: 'gateway down' }, { code: 0, stdout: 'not json', stderr: '' }, { code: 0, stdout: '{}', stderr: '' }]) {
      provider.execResponses.set('cron runs', bad);
      const res = await f.inject({ method: 'GET', url: '/v1/agents/a1/crons/job-1/runs', headers: as });
      expect(res.statusCode).toBe(503);
      expect(res.json().error).toMatch(/Couldn't read/);
    }
    provider.execResponses.set('cron runs', { code: 0, stdout: '{"entries":[]}', stderr: '' });
    const none = await f.inject({ method: 'GET', url: '/v1/agents/a1/crons/job-1/runs', headers: as });
    expect(none.statusCode).toBe(200);
    expect(none.json().runs).toEqual([]); // a real "not yet"
  });
});

describe('POST /v1/agents/:id/ask', () => {
  it('runs one agent turn and returns the answer', async () => {
    const { provider, f } = await world();
    provider.execResponses.set('agent --agent kitchen', { code: 0, stdout: 'Pasta tonight.\n', stderr: '' });
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/ask', headers: as, payload: { text: 'What is for dinner?' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ reply: 'Pasta tonight.' });
    expect(provider.execLog).toContainEqual(['agent', '--agent', 'kitchen', '-m', 'What is for dinner?']);
  });

  it('gives the answer of its one turn on a full disk too, though the agent cannot be marked as read (HB-2167)', async () => {
    const { store, provider, f } = await world();
    provider.execResponses.set('agent --agent kitchen', { code: 0, stdout: 'Pasta tonight.\n', stderr: '' });
    const said = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => { said.mockRestore(); });
    const freeDisk = fullDisk(store.rawDb());
    const ask = () => f.inject({ method: 'POST', url: '/v1/agents/a1/ask', headers: as, payload: { text: 'What is for dinner?' } });
    const res = await ask();
    expect([res.statusCode, res.json()]).toEqual([200, { reply: 'Pasta tonight.' }]);
    expect(provider.execLog.filter(([command]) => command === 'agent')).toHaveLength(1);
    expect(said.mock.calls).toEqual([[expect.stringMatching(/marked as read: database or disk is full$/)]]);
    expect(store.getAgentSeen(OWNER, 'a1')).toBeUndefined();
    freeDisk();
    expect((await ask()).statusCode).toBe(200);
    expect(store.getAgentSeen(OWNER, 'a1')).toBeGreaterThan(0);
  });

  it('is the owner\'s alone, needs a running agent and a message, and reports a failed turn', async () => {
    const { provider, f } = await world();
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a1/ask', headers: { 'x-hatchabot-owner': 'someone-else' }, payload: { text: 'hi' } })).statusCode).toBe(404);
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a1/ask', headers: as, payload: { text: '   ' } })).statusCode).toBe(400);
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a1/ask', headers: as, payload: { text: 'x'.repeat(8001) } })).statusCode).toBe(413);
    provider.execResponses.set('agent --agent kitchen', { code: 1, stdout: '', stderr: 'gateway said no, with config detail' });
    const bad = await f.inject({ method: 'POST', url: '/v1/agents/a1/ask', headers: as, payload: { text: 'hi' } });
    expect(bad.statusCode).toBe(502);
    expect(bad.body).not.toContain('config detail'); // stderr stays on the server
    const stopped = await world('STOPPED');
    expect((await stopped.f.inject({ method: 'POST', url: '/v1/agents/a1/ask', headers: as, payload: { text: 'hi' } })).statusCode).toBe(409);
  });
});

describe('delivery (regression: tasks on a web-only agent failed every run)', () => {
  it('a task that does not announce says --no-deliver', async () => {
    const { addCron } = await import('../src/orchestrator/schedules/crons.js');
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    await addCron(p, ref, 'kitchen', { name: 'q', message: 'm', everyMs: 60_000, announce: false });
    expect(p.execLog.at(-1)).toContain('--no-deliver');
    await addCron(p, ref, 'kitchen', { name: 'a', message: 'm', everyMs: 60_000, deliverTo: { channel: 'telegram', to: TG_ID } });
    expect(p.execLog.at(-1)).toEqual(expect.arrayContaining(['--announce', '--best-effort-deliver', '--channel', 'telegram', '--to', TG_ID]));
    expect(p.execLog.at(-1)).not.toContain('--no-deliver');
    // Announcing with no one to post to: OpenClaw 2026.9 refuses it every run, so it is quiet instead.
    await addCron(p, ref, 'kitchen', { name: 'b', message: 'm', everyMs: 60_000 });
    expect(p.execLog.at(-1)).toContain('--no-deliver');
    expect(p.execLog.at(-1)).not.toContain('--announce');
  });

  it('tasks that announce to no one are pointed at the owner\'s chat, or made quiet (2026-09-29)', async () => {
    const { retargetImplicitCrons } = await import('../src/orchestrator/schedules/crons.js');
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    p.execResponses.set('cron list', { code: 0, stderr: '', stdout: JSON.stringify({ jobs: [
      { id: 'j1', name: 'brief', enabled: true, delivery: { mode: 'announce', channel: 'last', bestEffort: true } },
      { id: 'j2', name: 'mine', enabled: true, delivery: { mode: 'announce', channel: 'telegram', to: TG_ID } },
      { id: 'j3', name: 'quiet', enabled: true, delivery: { mode: 'none' } },
      { id: 'j4', name: 'upkeep', enabled: true, declarationKey: 'openclaw.dreaming', delivery: { mode: 'announce', channel: 'last' } },
    ] }) });
    const r = await retargetImplicitCrons(p, ref, 'kitchen', { channel: 'telegram', to: TG_ID });
    expect(r).toEqual({ changed: 1, failed: 0, held: [] });
    const edits = p.execLog.filter((a) => a[0] === 'cron' && a[1] === 'edit');
    expect(edits).toEqual([['cron', 'edit', 'j1', '--announce', '--best-effort-deliver', '--channel', 'telegram', '--to', TG_ID]]);
    // No chat app: the same task goes quiet instead of failing every run.
    await retargetImplicitCrons(p, ref, 'kitchen', undefined);
    expect(p.execLog.filter((a) => a[0] === 'cron' && a[1] === 'edit').at(-1)).toEqual(['cron', 'edit', 'j1', '--no-deliver']);
  });

  it('a runner lost mid-pass still hands back the tasks it made quiet, to be pointed later (HB-0289)', async () => {
    const { retargetImplicitCrons } = await import('../src/orchestrator/schedules/crons.js');
    let quiet = false;
    const edits: string[][] = [];
    const jobs = () => [
      { id: 'one', enabled: true, delivery: { mode: quiet ? 'none' : 'announce' } },
      { id: 'two', enabled: true, delivery: { mode: 'announce' } },
      { id: 'three', enabled: true, delivery: { mode: 'announce' } },
    ];
    const p = {
      exec: async (_r: string, args: string[]) => {
        if (args[1] === 'list') return { code: 0, stderr: '', stdout: JSON.stringify({ jobs: jobs() }) };
        edits.push(args);
        if (args[2] === 'one') { quiet = args.includes('--no-deliver'); return { code: 0, stdout: '', stderr: '' }; }
        if (args[2] === 'two') throw new Error('runner disconnected');
        return { code: 1, stdout: '', stderr: 'gateway busy' };
      },
    };
    const r = await retargetImplicitCrons(p as any, 'r', 'kitchen', undefined);
    // "two" threw: it may have gone quiet, so it is remembered too; "three" was refused, still announcing.
    expect(r).toEqual({ changed: 1, failed: 2, held: ['one', 'two'] });
    // Once there is a recipient, the quieted one is pointed at it.
    const next = await retargetImplicitCrons(p as any, 'r', 'kitchen', { channel: 'telegram', to: TG_ID }, r.held);
    expect(next.held).toEqual([]);
    expect(edits.filter((a) => a[2] === 'one').at(-1)).toEqual(['cron', 'edit', 'one', '--announce', '--best-effort-deliver', '--channel', 'telegram', '--to', TG_ID]);
    expect(quiet).toBe(false);
  });

  it('a task made quiet before the owner was linked is pointed at them once they are (#64)', async () => {
    const { retargetImplicitCrons } = await import('../src/orchestrator/schedules/crons.js');
    const store = new Store(new Database(':memory:'));
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    const list = (jobs: unknown[]) => p.execResponses.set('cron list', { code: 0, stderr: '', stdout: JSON.stringify({ jobs }) });
    const edits = () => p.execLog.filter((a) => a[0] === 'cron' && a[1] === 'edit');
    // The owner's id is not known yet: the task goes quiet, and is remembered.
    list([
      { id: 'j1', name: 'brief', enabled: true, delivery: { mode: 'announce', channel: 'last' } },
      { id: 'j2', name: 'chosen quiet', enabled: true, delivery: { mode: 'none' } },
    ]);
    const first = await retargetImplicitCrons(p, ref, 'kitchen', undefined, store.quietedCrons('a1'));
    expect(first).toEqual({ changed: 1, failed: 0, held: ['j1'] });
    store.setQuietedCrons('a1', first.held, 'now');
    // The next pass, still no one: nothing changes, it stays remembered.
    list([
      { id: 'j1', name: 'brief', enabled: true, delivery: { mode: 'none' } },
      { id: 'j2', name: 'chosen quiet', enabled: true, delivery: { mode: 'none' } },
    ]);
    const second = await retargetImplicitCrons(p, ref, 'kitchen', undefined, store.quietedCrons('a1'));
    expect(second).toEqual({ changed: 0, failed: 0, held: ['j1'] });
    expect(edits()).toHaveLength(1);
    // The owner is linked: the held task announces to them; one quiet by choice stays quiet.
    const third = await retargetImplicitCrons(p, ref, 'kitchen', { channel: 'telegram', to: TG_ID }, store.quietedCrons('a1'));
    expect(third).toEqual({ changed: 1, failed: 0, held: [] });
    expect(edits().at(-1)).toEqual(['cron', 'edit', 'j1', '--announce', '--best-effort-deliver', '--channel', 'telegram', '--to', TG_ID]);
    expect(edits().some((a) => a[2] === 'j2')).toBe(false);
    store.setQuietedCrons('a1', third.held, 'now');
    expect(store.quietedCrons('a1')).toEqual([]);
    // A failed repoint keeps it waiting for the next pass.
    store.setQuietedCrons('a1', ['j1'], 'now');
    p.execResponses.set('cron edit', { code: 1, stdout: '', stderr: 'gateway busy' });
    expect(await retargetImplicitCrons(p, ref, 'kitchen', { channel: 'telegram', to: TG_ID }, store.quietedCrons('a1'))).toEqual({ changed: 0, failed: 1, held: ['j1'] });
    // A task made quiet while a pass ran (added on the Tasks page) is not forgotten
    // when the pass writes back what it settled (regression audit, 2026-10-22).
    const snapshot = store.quietedCrons('a1');
    store.addQuietedCron('a1', 'j3', 'now');
    store.setQuietedCrons('a1', [], 'now', snapshot);
    expect(store.quietedCrons('a1')).toEqual(['j3']);
  });

  it('a task created before there is anyone to post to is remembered, and announces once the owner is linked (review A17)', async () => {
    const { retargetImplicitCrons, addCron } = await import('../src/orchestrator/schedules/crons.js');
    const { provider, f, store } = await world();
    // A Telegram agent whose owner has not messaged it yet: no one to post to.
    store.insertChannel({ id: 'c1', agentId: 'a1', kind: 'telegram', accountId: 'kitchenbot', secretRef: 'channel/a1/bot-token', deepLink: 'https://t.me/kitchenbot', createdAt: 'now' });
    provider.execResponses.set('cron add', { code: 0, stdout: '{"id":"job-7"}', stderr: '' });
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/crons', headers: as, payload: { name: 'brief', message: 'm', everyMinutes: 60 } });
    expect(res.statusCode).toBe(201);
    expect(provider.execLog.find((a) => a[0] === 'cron' && a[1] === 'add')).toContain('--no-deliver');
    expect(store.quietedCrons('a1')).toEqual(['job-7']);
    // Quiet by choice is not remembered: it is the owner's to keep quiet.
    expect(await addCron(provider, (await store.getAgent('a1'))!.runtimeRef!, 'kitchen', { name: 'q', message: 'm', everyMs: 60_000, announce: false })).toEqual({ ok: true, id: 'job-7' });
    // The owner is linked: the next repair pass points it at them.
    provider.execResponses.set('cron list', { code: 0, stderr: '', stdout: JSON.stringify({ jobs: [{ id: 'job-7', name: 'brief', enabled: true, delivery: { mode: 'none' } }] }) });
    const r = await retargetImplicitCrons(provider, (await store.getAgent('a1'))!.runtimeRef!, 'kitchen', { channel: 'telegram', to: TG_ID }, store.quietedCrons('a1'));
    expect(r).toEqual({ changed: 1, failed: 0, held: [] });
    expect(provider.execLog.filter((a) => a[0] === 'cron' && a[1] === 'edit').at(-1)).toEqual(['cron', 'edit', 'job-7', '--announce', '--best-effort-deliver', '--channel', 'telegram', '--to', TG_ID]);
  });

  it('an agent with no chat app on an OpenClaw without conversation delivery stays quiet', async () => {
    const { provider, f } = await world(); // the mock reports OpenClaw "mock": not 2026.9+
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/crons', headers: as, payload: { name: 'brief', message: 'm', everyMinutes: 60 } });
    expect(res.statusCode).toBe(201);
    const add = provider.execLog.find((a) => a[0] === 'cron' && a[1] === 'add')!;
    expect(add).toContain('--no-deliver');
    expect(add).not.toContain('--announce');
    expect(add).not.toContain('--session');
  });
});

describe('an agent in no chat app: results go to its console conversation (2026-09-30)', () => {
  const on2026_9 = (p: MockProvider, ref: string) => p.infoOverride.set(ref, { openclawVersion: '2026.9.6' });

  it('cronTargetFor: the owner\'s chat first, the console conversation only with no chat app at all', async () => {
    const { cronTargetFor } = await import('../src/orchestrator/schedules/crons.js');
    const { store } = await world();
    const agent = store.getAgent('a1')!;
    expect(cronTargetFor(store, agent)).toEqual({ session: 'agent:kitchen:main' });
    // In a chat app but the owner's id there is unknown: nowhere safe, quiet (not the console —
    // "last" in that conversation is whoever wrote last).
    store.insertChannel({ id: 'c1', agentId: 'a1', kind: 'telegram', accountId: 'kitchenbot', secretRef: 'channel/a1/bot-token', deepLink: 'https://t.me/kitchenbot', createdAt: 'now' });
    expect(cronTargetFor(store, agent)).toBeUndefined();
    store.insertMembership({ id: 'm-own', agentId: 'a1', userId: OWNER, role: 'owner', channelUserId: TG_ID, status: 'active' } as any);
    expect(cronTargetFor(store, agent)).toEqual({ channel: 'telegram', to: TG_ID });
  });

  it('conversationDeliverySupported: 2026.9 and later only', async () => {
    const { conversationDeliverySupported } = await import('../src/orchestrator/schedules/crons.js');
    expect(conversationDeliverySupported('2026.9.6')).toBe(true);
    expect(conversationDeliverySupported('2026.10.1')).toBe(true);
    expect(conversationDeliverySupported('2027.1.0')).toBe(true);
    expect(conversationDeliverySupported('2026.7.1-2')).toBe(false);
    expect(conversationDeliverySupported('2026.8.3')).toBe(false);
    expect(conversationDeliverySupported(undefined)).toBe(false);
    expect(conversationDeliverySupported('mock')).toBe(false);
  });

  it('addCron binds the task to the conversation (current + its key), announcing with no channel, after making sure it exists', async () => {
    const { addCron } = await import('../src/orchestrator/schedules/crons.js');
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    on2026_9(p, ref);
    await addCron(p, ref, 'kitchen', { name: 'lunch', message: 'Suggest lunch.', cron: '30 11 * * *', tz: 'America/Toronto', deliverTo: { session: 'agent:kitchen:main' } });
    const add = p.execLog.at(-1)!;
    expect(add.slice(0, 2)).toEqual(['cron', 'add']);
    expect(add.join(' ')).toContain('--session current --session-key agent:kitchen:main --announce --best-effort-deliver');
    expect(add).not.toContain('--channel');
    expect(add).not.toContain('--to');
    expect(add).not.toContain('--no-deliver');
    // Before the add: the conversation is created, or adopted as it is.
    const create = p.execLog.at(-2)!;
    expect(create.slice(0, 4)).toEqual(['gateway', 'call', 'sessions.create', '--params']);
    expect(JSON.parse(create[4]!)).toEqual({ key: 'agent:kitchen:main', agentId: 'kitchen' });
    // Asked to be quiet: quiet, and no conversation is touched.
    const before = p.execLog.length;
    await addCron(p, ref, 'kitchen', { name: 'q', message: 'm', everyMs: 60_000, announce: false, deliverTo: { session: 'agent:kitchen:main' } });
    expect(p.execLog.slice(before).map((a) => a.slice(0, 2).join(' '))).toEqual(['cron add']);
    expect(p.execLog.at(-1)).toContain('--no-deliver');
  });

  it('a conversation target on an older OpenClaw is quiet, as before', async () => {
    const { addCron } = await import('../src/orchestrator/schedules/crons.js');
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    p.infoOverride.set(ref, { openclawVersion: '2026.7.1-2' });
    await addCron(p, ref, 'kitchen', { name: 'b', message: 'm', everyMs: 60_000, deliverTo: { session: 'agent:kitchen:main' } });
    expect(p.execLog.at(-1)).toContain('--no-deliver');
    expect(p.execLog.some((a) => a.includes('sessions.create'))).toBe(false);
  });

  it('ensureConversation leaves an existing conversation untouched, and refuses odd keys', async () => {
    const { ensureConversation } = await import('../src/orchestrator/schedules/crons.js');
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    p.execResponses.set('sh', { code: 0, stdout: 'yes', stderr: '' });
    expect(await ensureConversation(p, ref, 'kitchen', 'agent:kitchen:main')).toBe(true);
    const probe = p.execLog.at(-1)!;
    expect(probe[0]).toBe('sh');
    expect(probe[1]).toContain('session_nodes');
    expect(probe[1]).toContain('"agent:kitchen:main"');
    expect(p.execLog.some((a) => a.includes('sessions.create'))).toBe(false);
    const n = p.execLog.length;
    expect(await ensureConversation(p, ref, 'kitchen', "agent:kitchen:main'; rm -rf /")).toBe(false);
    expect(await ensureConversation(p, ref, 'Kitchen!', 'agent:kitchen:main')).toBe(false);
    expect(p.execLog.length).toBe(n);
  });

  it('a failed sessions.create does not stop the task being made', async () => {
    const { addCron } = await import('../src/orchestrator/schedules/crons.js');
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    on2026_9(p, ref);
    p.execResponses.set('gateway call sessions.create', { code: 1, stdout: '', stderr: 'gateway busy' });
    p.execResponses.set('cron add', { code: 0, stdout: '{"id":"job-7"}', stderr: '' });
    expect(await addCron(p, ref, 'kitchen', { name: 'b', message: 'm', everyMs: 60_000, deliverTo: { session: 'agent:kitchen:main' } })).toEqual({ ok: true, id: 'job-7' });
  });

  it('POST …/crons on a web-only 2026.9 agent posts into the console conversation', async () => {
    const { provider, f, store } = await world();
    on2026_9(provider, store.getAgent('a1')!.runtimeRef!);
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/crons', headers: as, payload: { name: 'brief', message: 'm', everyMinutes: 60 } });
    expect(res.statusCode).toBe(201);
    const add = provider.execLog.find((a) => a[0] === 'cron' && a[1] === 'add')!;
    expect(add.join(' ')).toContain('--session current --session-key agent:kitchen:main --announce');
    // …and quiet when asked (an edit of a quiet task keeps it quiet).
    const quiet = await f.inject({ method: 'POST', url: '/v1/agents/a1/crons', headers: as, payload: { name: 'q', message: 'm', everyMinutes: 60, announce: false } });
    expect(quiet.statusCode).toBe(201);
    expect(provider.execLog.filter((a) => a[0] === 'cron' && a[1] === 'add').at(-1)).toContain('--no-deliver');
  });

  it('the sweep binds implicit tasks to the console conversation and leaves ones already bound to a conversation', async () => {
    const { retargetImplicitCrons } = await import('../src/orchestrator/schedules/crons.js');
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    on2026_9(p, ref);
    p.execResponses.set('cron list', { code: 0, stderr: '', stdout: JSON.stringify({ jobs: [
      { id: 'j1', name: 'made in the app before', enabled: true, sessionTarget: 'isolated', delivery: { mode: 'announce', channel: 'last' } },
      { id: 'j2', name: 'asked for in the console', enabled: true, sessionTarget: 'current', sessionKey: 'agent:kitchen:main', delivery: { mode: 'announce', channel: 'last' } },
      { id: 'j3', name: 'asked for in web chat', enabled: true, sessionTarget: 'current', sessionKey: 'agent:kitchen:web:0123456789abcdef', delivery: { mode: 'announce', channel: 'last' } },
      { id: 'j4', name: 'quiet', enabled: true, sessionTarget: 'isolated', delivery: { mode: 'none' } },
      { id: 'j5', name: 'upkeep', enabled: true, declarationKey: 'openclaw.dreaming', delivery: { mode: 'announce', channel: 'last' } },
    ] }) });
    const r = await retargetImplicitCrons(p, ref, 'kitchen', { session: 'agent:kitchen:main' });
    expect(r).toEqual({ changed: 1, failed: 0, held: [] });
    expect(p.execLog.filter((a) => a[0] === 'cron' && a[1] === 'edit')).toEqual([
      ['cron', 'edit', 'j1', '--session', 'current', '--session-key', 'agent:kitchen:main', '--announce', '--best-effort-deliver'],
    ]);
    expect(p.execLog.filter((a) => a.includes('sessions.create'))).toHaveLength(1);
    // The same agent once it is in a chat app: every implicit one gets the owner's chat, bound or not.
    const r2 = await retargetImplicitCrons(p, ref, 'kitchen', { channel: 'telegram', to: TG_ID });
    expect(r2).toEqual({ changed: 3, failed: 0, held: [] });
    // A task bound to a conversation of its own is unbound as it is pointed at the chat:
    // `cron edit` leaves the session alone unless told, and a run in a web conversation
    // that is gone fails before the chat is reached (review R10). An unbound one gets the chat alone.
    const toChat = ['--announce', '--best-effort-deliver', '--channel', 'telegram', '--to', TG_ID];
    expect(p.execLog.filter((a) => a[0] === 'cron' && a[1] === 'edit').slice(1)).toEqual([
      ['cron', 'edit', 'j1', ...toChat],
      ['cron', 'edit', 'j2', ...toChat, '--session', 'isolated', '--clear-session-key'],
      ['cron', 'edit', 'j3', ...toChat, '--session', 'isolated', '--clear-session-key'],
    ]);
    // Nothing to change: not even the version is asked.
    const p2 = new MockProvider();
    const ref2 = await seedRuntime(p2);
    p2.execResponses.set('cron list', { code: 0, stderr: '', stdout: JSON.stringify({ jobs: [{ id: 'q', enabled: true, delivery: { mode: 'none' } }] }) });
    expect(await retargetImplicitCrons(p2, ref2, 'kitchen', { session: 'agent:kitchen:main' })).toEqual({ changed: 0, failed: 0, held: [] });
    expect(p2.execLog.map((a) => a.slice(0, 2).join(' '))).toEqual(['cron list']);
  });

  it('retargetCron unbinds a task bound to a conversation only when pointing it at a chat (review R10)', async () => {
    const { retargetCron } = await import('../src/orchestrator/schedules/crons.js');
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    const boundJob = { sessionTarget: 'current', sessionKey: 'agent:kitchen:web:0123456789abcdef' };
    await retargetCron(p, ref, 'j', { channel: 'telegram', to: TG_ID }, boundJob);
    await retargetCron(p, ref, 'j', { channel: 'telegram', to: TG_ID }, { sessionTarget: 'isolated' });
    await retargetCron(p, ref, 'j', { channel: 'telegram', to: TG_ID });
    await retargetCron(p, ref, 'j', { session: 'agent:kitchen:main' }, boundJob);
    await retargetCron(p, ref, 'j', undefined, boundJob);
    const edits = p.execLog.filter((a) => a[0] === 'cron' && a[1] === 'edit').map((a) => a.slice(3).join(' '));
    expect(edits).toEqual([
      `--announce --best-effort-deliver --channel telegram --to ${TG_ID} --session isolated --clear-session-key`,
      `--announce --best-effort-deliver --channel telegram --to ${TG_ID}`,
      `--announce --best-effort-deliver --channel telegram --to ${TG_ID}`,
      '--session current --session-key agent:kitchen:main --announce --best-effort-deliver',
      '--no-deliver',
    ]);
  });

  it('listCrons reads where a task runs and the conversation it is bound to', async () => {
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    p.execResponses.set('cron list', { code: 0, stderr: '', stdout: JSON.stringify({ jobs: [
      { id: 'j', enabled: true, sessionTarget: 'current', sessionKey: 'agent:kitchen:main', delivery: { mode: 'announce', channel: 'last' } },
      { id: 'k', enabled: true, sessionTarget: 'isolated', sessionKey: '' },
    ] }) });
    const [j, k] = await listCrons(p, ref, 'kitchen');
    expect(j).toMatchObject({ sessionTarget: 'current', sessionKey: 'agent:kitchen:main', announce: true, implicitDelivery: true });
    expect(k!.sessionTarget).toBe('isolated');
    expect(k!.sessionKey).toBeUndefined();
  });
});

// 2026-10-12: asked in its web chat at night for a summary every morning, an
// agent made the task itself (isolated, no recipient); the full pass runs only
// after a start and then daily, so the 8am run came first and reached no one.
describe('a task an agent makes in its chat is re-pointed within minutes, cheaply', () => {
  /** One row per task as the store read prints it: the job as stored, its id and last change. */
  const storeRead = (jobs: Array<Record<string, unknown>>) => ({ code: 0, stderr: '', stdout: JSON.stringify({ jobs }) });
  const madeInChat = { id: 'j1', name: 'Market summary', enabled: true, sessionTarget: 'isolated', delivery: { mode: 'announce' }, payload: { kind: 'agentTurn', message: 'Summarise the markets.' }, updatedAtMs: 1000 };

  it('pendingRetarget reads OpenClaw\'s task store with one shell and starts no CLI', async () => {
    const { pendingRetarget, cronStoreReadShell } = await import('../src/orchestrator/schedules/crons.js');
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    p.shellAnswers.set('readCronStore', storeRead([
      // A stored delivery with no mode is announce to the gateway.
      { ...madeInChat, delivery: {} },
      { id: 'j2', enabled: true, sessionTarget: 'current', sessionKey: 'agent:kitchen:main', delivery: { mode: 'announce' }, updatedAtMs: 1 },
      { id: 'j3', enabled: true, sessionTarget: 'isolated', delivery: { mode: 'none' }, updatedAtMs: 1 },
      { id: 'j4', enabled: true, declarationKey: 'openclaw.dreaming', delivery: { mode: 'announce' }, updatedAtMs: 1 },
    ]));
    expect(await pendingRetarget(p, ref, 'kitchen', { session: 'agent:kitchen:main' })).toEqual({ ids: ['j1'], sig: 'j1@1000' });
    expect(p.execLog.filter((a) => a[0] !== 'sh')).toEqual([]);
    expect(p.execLog.find((a) => a[0] === 'sh')![1]).toBe(cronStoreReadShell('kitchen'));
    expect(cronStoreReadShell('kitchen')).toContain('/home/node/.openclaw/state/openclaw.sqlite');
    expect(cronStoreReadShell('kitchen')).toMatch(/from cron_jobs .* kitchen 2>\/dev\/null/);
    // A held task is due once there is someone to post to.
    p.shellAnswers.set('readCronStore', storeRead([{ id: 'h', enabled: true, delivery: { mode: 'none' }, updatedAtMs: 5 }]));
    expect((await pendingRetarget(p, ref, 'kitchen', undefined, ['h']))!.ids).toEqual([]);
    expect((await pendingRetarget(p, ref, 'kitchen', { channel: 'telegram', to: TG_ID }, ['h']))!.ids).toEqual(['h']);
    // No store (an older OpenClaw), a failed read, or a bad slug: unknown, not "nothing due".
    p.shellAnswers.set('readCronStore', { code: 0, stderr: '', stdout: '' });
    expect(await pendingRetarget(p, ref, 'kitchen', undefined)).toBeUndefined();
    p.shellAnswers.set('readCronStore', { code: 0, stderr: '', stdout: 'not json' });
    expect(await pendingRetarget(p, ref, 'kitchen', undefined)).toBeUndefined();
    expect(await pendingRetarget(p, ref, "x'; rm -rf /", undefined)).toBeUndefined();
  });

  it('the quick pass re-points a web-chat-only agent\'s new task, and starts the CLI only when one is due', async () => {
    const { CRON_QUICK_CHECK_MS } = await import('../src/orchestrator/schedules/crons.js');
    expect(CRON_QUICK_CHECK_MS).toBeLessThanOrEqual(10 * 60_000);
    const { provider, f, store, routes } = await world();
    provider.infoOverride.set(store.getAgent('a1')!.runtimeRef!, { openclawVersion: '2026.9.8' });
    const quick = routes.services.schedules.sweeps.quickCronRetarget;
    const cli = () => provider.execLog.filter((a) => a[0] === 'cron');
    // Nothing due: one read, no CLI.
    provider.shellAnswers.set('readCronStore', storeRead([{ ...madeInChat, sessionTarget: 'current', sessionKey: 'agent:kitchen:main' }]));
    await quick();
    expect(cli()).toEqual([]);
    // The agent made the task in its chat: pointed at its web chat on this pass.
    provider.shellAnswers.set('readCronStore', storeRead([madeInChat]));
    provider.execResponses.set('cron list', { code: 0, stderr: '', stdout: JSON.stringify({ jobs: [madeInChat] }) });
    await quick();
    expect(cli().filter((a) => a[1] === 'edit')).toEqual([
      ['cron', 'edit', 'j1', '--session', 'current', '--session-key', 'agent:kitchen:main', '--announce', '--best-effort-deliver'],
    ]);
    expect(store.listEvents(['a1']).some((e) => e.event === 'cron.retargeted')).toBe(true);
    // The same task, unchanged since (the edit did not take): not tried again every few minutes.
    provider.execLog.length = 0;
    await quick();
    expect(cli()).toEqual([]);
    // Once it changes, it is looked at again.
    provider.shellAnswers.set('readCronStore', storeRead([{ ...madeInChat, updatedAtMs: 2000 }]));
    await quick();
    expect(cli().map((a) => a.slice(0, 2).join(' '))).toEqual(['cron list', 'cron edit']);
    // An agent that is not running is not read at all.
    store.setAgentState('a1', 'STOPPED');
    provider.execLog.length = 0;
    await quick();
    expect(provider.execLog).toEqual([]);
  });
});

describe('a task aimed at a chat app the agent is no longer in (HB-0401)', () => {
  /** What the Schedule tab makes: names the channel and the owner on it. */
  const job = (over: Record<string, unknown> = {}) => ({
    id: 'j1', name: 'Morning note', enabled: true, sessionTarget: 'isolated',
    delivery: { mode: 'announce', channel: 'telegram', to: TG_ID, bestEffort: true },
    payload: { kind: 'agentTurn', message: 'Write the note.' }, updatedAtMs: 1000, ...over,
  });
  const runtime = async (jobs: unknown[], version = '2026.9.8') => {
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    p.infoOverride.set(ref, { openclawVersion: version });
    p.execResponses.set('cron list', { code: 0, stderr: '', stdout: JSON.stringify({ jobs }) });
    const edits = () => p.execLog.filter((a) => a[0] === 'cron' && a[1] === 'edit');
    return { p, ref, edits };
  };
  const CONSOLE = { session: 'agent:kitchen:main' };

  it('the last chat app gone: re-pointed at the console conversation, its old recipient cleared', async () => {
    const { retargetImplicitCrons } = await import('../src/orchestrator/schedules/crons.js');
    const { p, ref, edits } = await runtime([job()]);
    const r = await retargetImplicitCrons(p, ref, 'kitchen', CONSOLE, [], {});
    expect(r).toEqual({ changed: 1, failed: 0, held: [] });
    expect(edits()).toEqual([['cron', 'edit', 'j1', '--session', 'current', '--session-key', 'agent:kitchen:main', '--announce', '--best-effort-deliver',
      '--clear-channel', '--clear-to', '--clear-thread-id', '--clear-account']]);
  });

  it('one of several gone: re-pointed at the app that is left', async () => {
    const { retargetImplicitCrons } = await import('../src/orchestrator/schedules/crons.js');
    const { p, ref, edits } = await runtime([job()]);
    const r = await retargetImplicitCrons(p, ref, 'kitchen', { channel: 'discord', to: 'user:abc123' }, [], { discord: 'hatchabot' });
    expect(r.changed).toBe(1);
    expect(edits()).toEqual([['cron', 'edit', 'j1', '--announce', '--best-effort-deliver', '--channel', 'discord', '--to', 'user:abc123', '--clear-thread-id', '--clear-account']]);
  });

  it('nobody to post to yet: quiet and remembered, as a task with no recipient is', async () => {
    const { retargetImplicitCrons } = await import('../src/orchestrator/schedules/crons.js');
    const { p, ref, edits } = await runtime([job()]);
    const r = await retargetImplicitCrons(p, ref, 'kitchen', undefined, [], { discord: 'hatchabot' });
    expect(r).toEqual({ changed: 1, failed: 0, held: ['j1'] });
    expect(edits()).toEqual([['cron', 'edit', 'j1', '--no-deliver']]);
  });

  it('a task quiet and held with its old channel still on it loses that channel when it goes to the console', async () => {
    const { retargetImplicitCrons } = await import('../src/orchestrator/schedules/crons.js');
    const { p, ref, edits } = await runtime([job({ delivery: { mode: 'none', channel: 'telegram', to: TG_ID } })]);
    const r = await retargetImplicitCrons(p, ref, 'kitchen', CONSOLE, ['j1'], {});
    expect(r).toEqual({ changed: 1, failed: 0, held: [] });
    expect(edits()[0]).toEqual(expect.arrayContaining(['--clear-channel', '--clear-to']));
  });

  it('a task bound to a conversation of its own stays there, without the app it named', async () => {
    const { retargetImplicitCrons } = await import('../src/orchestrator/schedules/crons.js');
    const { p, ref, edits } = await runtime([job({ sessionTarget: 'current', sessionKey: 'agent:kitchen:other' })]);
    await retargetImplicitCrons(p, ref, 'kitchen', CONSOLE, [], {});
    expect(edits()).toEqual([['cron', 'edit', 'j1', '--session', 'current', '--session-key', 'agent:kitchen:other', '--announce', '--best-effort-deliver',
      '--clear-channel', '--clear-to', '--clear-thread-id', '--clear-account']]);
  });

  it('left alone: a task on an app still attached, one Hatchabot does not manage, a quiet one, and OpenClaw\'s own', async () => {
    const { retargetImplicitCrons, pendingRetarget } = await import('../src/orchestrator/schedules/crons.js');
    const jobs = [
      job(),
      job({ id: 'j2', delivery: { mode: 'announce', channel: 'whatsapp', to: '+15550100' } }),
      job({ id: 'j3', delivery: { mode: 'none', channel: 'discord', to: 'user:abc123' } }),
      job({ id: 'j4', declarationKey: 'openclaw.dreaming', delivery: { mode: 'announce', channel: 'discord', to: 'user:abc123' } }),
    ];
    const { p, ref, edits } = await runtime(jobs);
    const target = { channel: 'telegram' as const, to: TG_ID };
    expect(await retargetImplicitCrons(p, ref, 'kitchen', target, [], { telegram: 'kitchen_bot' })).toEqual({ changed: 0, failed: 0, held: [] });
    expect(edits()).toEqual([]);
    p.shellAnswers.set('readCronStore', { code: 0, stderr: '', stdout: JSON.stringify({ jobs }) });
    expect((await pendingRetarget(p, ref, 'kitchen', target, [], { telegram: 'kitchen_bot' }))!.ids).toEqual([]);
  });

  it('a task naming a bot the agent no longer has drops only the bot, whoever it is for, also with nobody else to post to (HB-2141)', async () => {
    const { retargetImplicitCrons, pendingRetarget } = await import('../src/orchestrator/schedules/crons.js');
    const asked = job({ delivery: { mode: 'announce', channel: 'telegram', to: 'telegram:10002', accountId: 'old_bot' } });
    const { p, ref, edits } = await runtime([asked]);
    p.shellAnswers.set('readCronStore', { code: 0, stderr: '', stdout: JSON.stringify({ jobs: [asked] }) });
    for (const target of [{ channel: 'telegram' as const, to: TG_ID }, undefined]) {
      expect((await pendingRetarget(p, ref, 'kitchen', target, [], { telegram: 'New_Bot' }))!.ids).toEqual(['j1']);
      p.execLog.length = 0;
      const remembered: unknown[] = [];
      expect(await retargetImplicitCrons(p, ref, 'kitchen', target, [], { telegram: 'New_Bot' }, () => true, () => {}, (j) => { remembered.push(j.deliveryAccountId, edits().length); }))
        .toEqual({ changed: 1, failed: 0, held: [] });
      expect(edits()).toEqual([['cron', 'edit', 'j1', '--clear-account']]);
      expect(remembered).toEqual(['old_bot', 0]); // as it was, before the edit: a later adopt knows its copy by it
    }
    // Refused: counted, and the task is left as it was. No longer the agent this pass is for: nothing is sent.
    p.execResponses.set('cron edit', { code: 1, stdout: '', stderr: 'no' });
    expect(await retargetImplicitCrons(p, ref, 'kitchen', undefined, [], { telegram: 'New_Bot' })).toEqual({ changed: 0, failed: 1, held: [] });
    p.execLog.length = 0;
    let looks = 0;
    await retargetImplicitCrons(p, ref, 'kitchen', undefined, [], { telegram: 'New_Bot' }, () => ++looks < 4);
    expect(edits()).toEqual([]);
  });

  it('a bot the agent still has is left in a task, in any case, and so is any bot while the agent\'s own are not known', async () => {
    const { retargetImplicitCrons, tasksToRetarget } = await import('../src/orchestrator/schedules/crons.js');
    const via = (id: string, delivery: object, more: object = {}) => job({ id, delivery: { mode: 'announce', to: TG_ID, ...delivery }, ...more });
    const jobs = [
      via('own', { channel: 'telegram', accountId: 'kitchen_bot' }),
      via('discord', { channel: 'discord', to: 'user:abc123', accountId: 'hatchabot' }),
      via('quiet', { mode: 'none', channel: 'telegram', accountId: 'old_bot' }),
      via('theirs', { channel: 'whatsapp', to: '+15550100', accountId: 'old_bot' }),
      via('system', { channel: 'telegram', accountId: 'old_bot' }, { declarationKey: 'openclaw.dreaming' }),
    ];
    const { p, ref, edits } = await runtime(jobs);
    const target = { channel: 'telegram' as const, to: TG_ID };
    expect(await retargetImplicitCrons(p, ref, 'kitchen', target, [], { telegram: 'Kitchen_Bot', discord: 'hatchabot' })).toEqual({ changed: 0, failed: 0, held: [] });
    expect(edits()).toEqual([]);
    const { listCrons } = await import('../src/orchestrator/schedules/crons.js');
    p.execResponses.set('cron list', { code: 0, stderr: '', stdout: JSON.stringify({ jobs: [via('old', { channel: 'telegram', accountId: 'old_bot' })] }) });
    expect(tasksToRetarget(await listCrons(p, ref, 'kitchen'), target, [], undefined)).toEqual([]); // tasks still being adopted
  });

  it('the quick check finds it, so a removal reaches the task within minutes', async () => {
    const { pendingRetarget } = await import('../src/orchestrator/schedules/crons.js');
    const { p, ref } = await runtime([]);
    p.shellAnswers.set('readCronStore', { code: 0, stderr: '', stdout: JSON.stringify({ jobs: [job()] }) });
    expect(await pendingRetarget(p, ref, 'kitchen', CONSOLE, [], {})).toEqual({ ids: ['j1'], sig: 'j1@1000' });
  });

  it('the quick pass, end to end: a web-only agent\'s task for the bot it just lost lands in its console', async () => {
    const { provider, f, store, routes } = await world();
    const ref = store.getAgent('a1')!.runtimeRef!;
    provider.infoOverride.set(ref, { openclawVersion: '2026.9.8' });
    provider.shellAnswers.set('readCronStore', { code: 0, stderr: '', stdout: JSON.stringify({ jobs: [job()] }) });
    provider.execResponses.set('cron list', { code: 0, stderr: '', stdout: JSON.stringify({ jobs: [job()] }) });
    await routes.services.schedules.sweeps.quickCronRetarget();
    expect(provider.execLog.filter((a) => a[0] === 'cron' && a[1] === 'edit')[0]).toEqual(expect.arrayContaining(['--session-key', 'agent:kitchen:main', '--clear-channel', '--clear-to']));
  });

  it('not while its tasks are still being adopted: the next try would not know it had brought one over', async () => {
    const { provider, f, store, routes } = await world();
    const ref = store.getAgent('a1')!.runtimeRef!;
    provider.infoOverride.set(ref, { openclawVersion: '2026.9.8' });
    provider.shellAnswers.set('readCronStore', { code: 0, stderr: '', stdout: JSON.stringify({ jobs: [job()] }) });
    provider.execResponses.set('cron list', { code: 0, stderr: '', stdout: JSON.stringify({ jobs: [job()] }) });
    vi.spyOn(store, 'listAdoptPending').mockReturnValue([{ agentId: 'a1', path: '/made/up' }] as never);
    await routes.services.schedules.sweeps.retargetCronSweep();
    expect(provider.execLog.filter((a) => a[0] === 'cron' && a[1] === 'edit')).toEqual([]);
  });
});

describe("OpenClaw's own tasks (2026-09-25)", () => {
  it('a declared job is marked system, shown by its display name; removing or changing it is a clear refusal, not "may no longer exist"', async () => {
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    p.execResponses.set('cron list', { code: 0, stdout: JSON.stringify({ jobs: [
      { id: 'sys-1', declarationKey: 'skill-collection-review:kitchen', displayName: 'Skill collection review (kitchen)', name: 'skill-collection-review-kitchen', enabled: true, schedule: { kind: 'every', everyMs: 604800000 }, payload: { kind: 'agentTurn', message: 'Review…' } },
      { id: 'job-9', name: 'Mine', enabled: true, schedule: { kind: 'cron', expr: '0 9 * * *' }, payload: { kind: 'agentTurn', message: 'x' } },
    ] }), stderr: '' });
    const crons = await listCrons(p, ref, 'kitchen');
    expect(crons.map((c) => [c.id, c.system, c.name])).toEqual([['sys-1', true, 'Skill collection review (kitchen)'], ['job-9', false, 'Mine']]);
    p.execResponses.set('cron rm', { code: 1, stdout: '', stderr: 'Error: system-owned monitor jobs cannot be removed by cron clients' });
    await expect(deleteCron(p, ref, 'sys-1')).rejects.toBeInstanceOf(CronSystemOwnedError);
    p.execResponses.set('cron disable', { code: 1, stdout: '', stderr: 'Error: system-owned monitor jobs cannot be edited by cron clients' });
    await expect(setCronEnabled(p, ref, 'sys-1', false)).rejects.toBeInstanceOf(CronSystemOwnedError);
    p.execResponses.set('cron rm', { code: 1, stdout: '', stderr: 'no such job' });
    expect(await deleteCron(p, ref, 'gone')).toBe(false); // still the plain "no longer exists" answer
  });
});

describe('msToEvery (10th audit: 20s intervals became "0m")', () => {
  it('is seconds-accurate and never emits a zero interval', () => {
    expect(msToEvery(20_000)).toBe('20s');
    expect(msToEvery(90_000)).toBe('90s');
    expect(msToEvery(60_000)).toBe('1m');
    expect(msToEvery(15 * 60_000)).toBe('15m');
    expect(msToEvery(2 * 3_600_000)).toBe('2h');
    expect(msToEvery(1)).toBe('1s'); // floor, not 0
  });
});

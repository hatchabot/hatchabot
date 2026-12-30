import { provisionRunning } from './helpers/provisionRunning.js';
import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { Store } from '../src/store/store.js';
import { SCHEMA_STEPS } from '../src/store/schemaVersion.js';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockProvider } from '../src/providers/mockProvider.js';
import { findShellOperation } from '../src/providers/mockShellOperations.js';
import { busyDone } from '../src/orchestrator/coordination/busy.js';
import { testWorld } from './helpers/testWorld.js';
import { cronStoreReadShell, readCronStore, type Cron } from '../src/orchestrator/schedules/crons.js';
import { TASK_NOTES_PER_HOUR, dueTaskNotes, taskNoteText, usedUpRun } from '../src/orchestrator/schedules/taskNotes.js';

/**
 * HB-0537: an agent in no chat app writes a scheduled task's result into its
 * console conversation, and nothing reached the owner's phone. A task they
 * tick "Tell me on Telegram when it runs" for now gets a note from their
 * Hatchabot agent's bot each time it has run: the task, the agent and a link.
 * Never the result.
 */

const OWNER = 'user-owner';
const as = { 'x-hatchabot-owner': OWNER };
/** A short synthetic Telegram ID. */
const TG_ID = '501';
const BOT = ['fake', 'bot', 'token'].join('-');

const job = (over: Partial<Cron> = {}): Cron => ({ id: 'j1', name: 'Market report', enabled: true, ...over });

describe('which runs are told (dueTaskNotes)', () => {
  it('tells a finished run newer than the setting and the last one told, once', () => {
    const since = 1_000;
    // Ran before it was turned on: not what was asked about.
    expect(dueTaskNotes([{ jobId: 'j1', sinceMs: since }], [job({ lastRunAtMs: 900, lastStatus: 'ok' })]))
      .toEqual({ due: [], seen: [], gone: [] });
    // Ran since: told, and marked seen.
    expect(dueTaskNotes([{ jobId: 'j1', sinceMs: since }], [job({ lastRunAtMs: 2_000, lastStatus: 'ok' })])).toEqual({
      due: [{ jobId: 'j1', name: 'Market report', status: 'ok', runAtMs: 2_000 }], seen: [{ jobId: 'j1', runMs: 2_000 }], gone: [],
    });
    // The same run again: nothing.
    expect(dueTaskNotes([{ jobId: 'j1', sinceMs: since, seenRunMs: 2_000 }], [job({ lastRunAtMs: 2_000, lastStatus: 'ok' })]).due).toEqual([]);
    // A failed run is told as failed; a skipped one is seen but not told.
    expect(dueTaskNotes([{ jobId: 'j1', sinceMs: since, seenRunMs: 2_000 }], [job({ lastRunAtMs: 3_000, lastStatus: 'error' })]).due[0]!.status).toBe('error');
    expect(dueTaskNotes([{ jobId: 'j1', sinceMs: since }], [job({ lastRunAtMs: 3_000, lastStatus: 'skipped' })]))
      .toEqual({ due: [], seen: [{ jobId: 'j1', runMs: 3_000 }], gone: [] });
    // Never run: nothing. No name: still told, as a scheduled task.
    expect(dueTaskNotes([{ jobId: 'j1', sinceMs: since }], [job()]).due).toEqual([]);
    expect(dueTaskNotes([{ jobId: 'j1', sinceMs: since }], [job({ name: '  ', lastRunAtMs: 2_000, lastStatus: 'ok' })]).due[0]!.name).toBe('A scheduled task');
  });

  it('forgets a task that is gone, or is OpenClaw\'s own, but never on an empty list', () => {
    const s = [{ jobId: 'j1', sinceMs: 0 }, { jobId: 'sys', sinceMs: 0 }];
    expect(dueTaskNotes(s, [job({ id: 'other' }), job({ id: 'sys', system: true, lastRunAtMs: 5, lastStatus: 'ok' })]).gone).toEqual(['j1', 'sys']);
    expect(dueTaskNotes(s, []).gone).toEqual([]);
  });

  it('a one-time task now gone: its run is told, but not one already told or from before the setting (usedUpRun)', () => {
    const s = { jobId: 'j1', sinceMs: 1_000, once: 'Water the garden' };
    const ran = (runAtMs: number) => [{ runAtMs, status: 'ok' }];
    expect(usedUpRun(s, ran(2_000))).toEqual({ jobId: 'j1', name: 'Water the garden', status: 'ok', runAtMs: 2_000 });
    expect(usedUpRun({ ...s, seenRunMs: 2_000 }, ran(2_000))).toBeUndefined();
    expect(usedUpRun(s, ran(1_000))).toBeUndefined();
  });
});

describe('the note (taskNoteText)', () => {
  const now = Date.UTC(2026, 10, 7, 8, 1);
  it('says which task, from which agent, whether it worked, and links to the agent — never the result', () => {
    expect(taskNoteText({ agent: 'Kitchen', task: 'Market report', status: 'ok', runAtMs: now - 60_000, now, link: 'https://box.example.org/#console=kitchen' })).toEqual({
      headline: '"Market report" from Kitchen has run.', tail: 'Read it in Hatchabot: https://box.example.org/#console=kitchen',
    });
    expect(taskNoteText({ agent: 'Kitchen', task: 'Market report', status: 'error', runAtMs: now, now })).toEqual({
      headline: '"Market report" from Kitchen ran, but failed.', tail: 'See what went wrong in the Hatchabot app.',
    });
  });
  it('a run seen late says how long ago it ran; long names are cut', () => {
    expect(taskNoteText({ agent: 'K', task: 'T', status: 'ok', runAtMs: now - 40 * 60_000, now }).headline).toBe('"T" from K has run (it ran 40 minutes ago).');
    expect(taskNoteText({ agent: 'K', task: 'T', status: 'ok', runAtMs: now - 5 * 3_600_000, now }).headline).toMatch(/it ran 5 hours ago/);
    expect(taskNoteText({ agent: 'K', task: 'T', status: 'ok', runAtMs: now - 3 * 86_400_000, now }).headline).toMatch(/it ran 3 days ago/);
    const long = taskNoteText({ agent: 'A'.repeat(100), task: 'x\n'.repeat(100), status: 'ok', runAtMs: now, now }).headline;
    expect(long.length).toBeLessThan(170);
    expect(long).not.toContain('\n');
  });
});

describe('the task store read carries each task\'s run state (cronStoreReadShell)', () => {
  /** The shell as it runs in the container, pointed at a database here and at this Node. */
  const runShell = (db: string) => {
    const sh = cronStoreReadShell('kitchen')
      .replaceAll('/home/node/.openclaw/state/openclaw.sqlite', db)
      .replace("&& node -e '", `&& '${process.execPath}' -e '`);
    return execFileSync('sh', ['-c', sh], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
  };
  it('reads state_json beside job_json (OpenClaw 2026.9), and still reads a table without it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-cronstore-'));
    try {
      const path = join(dir, 'openclaw.sqlite');
      const db = new Database(path);
      db.exec(`CREATE TABLE cron_jobs (job_id TEXT, declaration_key TEXT, agent_id TEXT, job_json TEXT, updated_at INTEGER, state_json TEXT NOT NULL DEFAULT '{}')`);
      db.prepare('INSERT INTO cron_jobs VALUES (?, ?, ?, ?, ?, ?)').run('j1', null, 'kitchen',
        JSON.stringify({ name: 'Market report', enabled: true, payload: { kind: 'agentTurn', message: 'Write it.' } }), 1000,
        JSON.stringify({ lastRunAtMs: 5000, lastRunStatus: 'ok', lastDurationMs: 1200 }));
      db.prepare('INSERT INTO cron_jobs VALUES (?, ?, ?, ?, ?, ?)').run('other', null, 'someone-else', '{}', 1, '{}');
      db.close();
      const out = JSON.parse(runShell(path)) as { jobs: Array<Record<string, any>> };
      expect(out.jobs.map((j) => j.id)).toEqual(['j1']);
      expect(out.jobs[0]).toMatchObject({ id: 'j1', name: 'Market report', updatedAtMs: 1000, state: { lastRunAtMs: 5000, lastRunStatus: 'ok' } });

      const old = join(dir, 'old.sqlite');
      const db2 = new Database(old);
      db2.exec('CREATE TABLE cron_jobs (job_id TEXT, declaration_key TEXT, agent_id TEXT, job_json TEXT, updated_at INTEGER)');
      db2.prepare('INSERT INTO cron_jobs VALUES (?, ?, ?, ?, ?)').run('j1', null, null, JSON.stringify({ name: 'Old' }), 7);
      db2.close();
      const out2 = JSON.parse(runShell(old)) as { jobs: Array<Record<string, any>> };
      expect(out2.jobs).toEqual([{ name: 'Old', id: 'j1', updatedAtMs: 7 }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('readCronStore gives the run state as listCrons would', async () => {
    const p = new MockProvider();
    const { runtimeRef } = await provisionRunning(p, { agentId: 'a1', slug: 'kitchen', workspace: { files: {}, configPatch: {} }, env: {} } as any);
    p.shellAnswers.set('readCronStore', { code: 0, stderr: '', stdout: JSON.stringify({ jobs: [{ id: 'j1', name: 'Market report', enabled: true, updatedAtMs: 4, state: { lastRunAtMs: 5000, lastRunStatus: 'error', consecutiveErrors: 2 } }] }) });
    const read = await readCronStore(p, runtimeRef, 'kitchen');
    expect(read!.jobs[0]).toMatchObject({ id: 'j1', lastRunAtMs: 5000, lastStatus: 'error', consecutiveErrors: 2 });
    expect(read!.stamp.get('j1')).toBe(4);
  });

  it('uses authoritative state_json when a legacy job definition still contains stale state', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-cronstate-'));
    try {
      const path = join(dir, 'openclaw.sqlite');
      const db = new Database(path);
      db.exec('CREATE TABLE cron_jobs (job_id TEXT, declaration_key TEXT, agent_id TEXT, job_json TEXT, updated_at INTEGER, state_json TEXT)');
      db.prepare('INSERT INTO cron_jobs VALUES (?, ?, ?, ?, ?, ?)').run('j1', null, 'kitchen',
        JSON.stringify({ name: 'Market report', state: { lastRunAtMs: 1000, lastRunStatus: 'error' } }), 1,
        JSON.stringify({ lastRunAtMs: 5000, lastRunStatus: 'ok' }));
      const state = () => JSON.parse(runShell(path)).jobs[0].state;
      expect(state()).toEqual({ lastRunAtMs: 5000, lastRunStatus: 'ok' });
      db.prepare('UPDATE cron_jobs SET state_json = ?').run('{}');
      expect(state()).toEqual({});
      db.prepare('UPDATE cron_jobs SET state_json = ?').run('invalid');
      expect(runShell(path)).toBe('');
      db.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('Tell me on Telegram when it runs (HB-0537)', () => {
  const storeRead = (jobs: Array<Record<string, unknown>>) => ({ code: 0, stderr: '', stdout: JSON.stringify({ jobs }) });
  /** A task bound to the agent's console conversation, as an agent in no chat app has them: nothing to re-point. */
  const stored = (state: Record<string, unknown> | undefined, over: Record<string, unknown> = {}) => ({
    id: 'j1', name: 'Market report', enabled: true, sessionTarget: 'current', sessionKey: 'agent:kitchen:main',
    delivery: { mode: 'announce' }, payload: { kind: 'agentTurn', message: 'Write the market report.' }, updatedAtMs: 1000,
    ...(state ? { state } : {}), ...over,
  });

  const taskRuns = (provider: MockProvider, jobs: Array<Record<string, unknown>>) =>
    provider.shellAnswers.set('readCronStore', storeRead(jobs));

  async function world(opts: { db?: Database.Database; again?: Pick<Awaited<ReturnType<typeof testWorld>>, 'provider' | 'secrets'>; bot?: boolean; discord?: (secret: string, user: string, text: string, beforeSend?: () => boolean) => Promise<boolean>; slack?: (secret: string, user: string, text: string, beforeSend?: () => boolean) => Promise<boolean>; afterPush?: () => void } = {}) {
    const { store, secrets, provider, f, register } = testWorld({ db: opts.db, ...opts.again });
    // `again`: Hatchabot started again over the same database and machine, with everything there already.
    if (!opts.again) await household();
    async function household() {
    store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
    const { runtimeRef } = await provisionRunning(provider, { agentId: 'a1', slug: 'kitchen', workspace: { files: {}, configPatch: {} }, env: {} } as any);
    provider.infoOverride.set(runtimeRef, { openclawVersion: '2026.9.8' });
    store.insertAgent({ id: 'a1', ownerId: OWNER, name: 'Kitchen', slug: 'kitchen', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', runtimeRef, persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' } as any);
    // The owner's Hatchabot agent, with its own Telegram bot and the owner linked on it.
    store.insertAgent({ id: 'ops1', ownerId: OWNER, name: 'Hatchabot', slug: 'hatchabot', state: 'STOPPED', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: true, ops: true, createdAt: 'now', updatedAt: 'now' } as any);
    if (opts.bot !== false) {
      store.insertChannel({ id: 'c1', agentId: 'ops1', kind: 'telegram', accountId: 'HouseBot', secretRef: 's1', deepLink: 'https://t.me/HouseBot', createdAt: 'now' } as never);
      await secrets.put('s1', BOT);
      store.insertMembership({ id: 'm1', agentId: 'ops1', userId: OWNER, role: 'owner', displayName: 'Me', channelUserId: TG_ID, status: 'active' } as never);
    }
    }
    const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
    const pushFetch = (async (url: unknown, init?: { body?: unknown }) => {
      sent.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) });
      opts.afterPush?.();
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    const routes = await register({
      connectors: { ...(opts.slack && { slack: { dm: opts.slack } as never }), ...(opts.discord && { discord: { dm: opts.discord } as never }) },
      pushFetch, publicUrl: 'https://box.example.org',
      channel: { pool: { availableCount: () => 0 }, release: async () => {} } as any,
    });
    const quick = () => routes.services.schedules.sweeps.quickCronRetarget();
    return { store, provider, secrets, f, sent, quick, routes };
  }

  it.each([false, true])('an upgraded subscription reaches Discord unless Telegram is linked (Telegram = %s)', async telegram => {
    const db = new Database(':memory:');
    new Store(db, SCHEMA_STEPS.slice(0, 144)); // v2.207.0
    db.exec("INSERT INTO cron_notes (agent_id, job_id, since_ms) VALUES ('a1', 'j1', 0)");
    const messages: string[] = [];
    const w = await world({ db, bot: telegram, discord: async (_secret, user, text, beforeSend) => {
      if (!beforeSend?.()) return false;
      expect(user).toBe('fixture-owner');
      messages.push(text);
      return true;
    } });
    try {
      if (!telegram) w.store.insertMembership({ id: 'm1', agentId: 'ops1', userId: OWNER, role: 'owner', status: 'active' });
      w.store.insertChannel({ id: 'discord', agentId: 'ops1', kind: 'discord', accountId: 'app', secretRef: 'discord', createdAt: 'now', deepLink: 'x' });
      await w.secrets.put('discord', 'fixture');
      w.store.bindMemberIdentity('ops1', OWNER, 'discord', 'fixture-owner');
      taskRuns(w.provider, [stored({ lastRunAtMs: 5000, lastRunStatus: 'ok' })]);
      await w.quick();
      expect(messages).toEqual(telegram ? [] : [expect.stringContaining('Market report')]);
      expect(w.sent.map(s => s.body.text)).toEqual(telegram ? [expect.stringContaining('Market report')] : []);
    } finally { await w.f.close(); db.close(); }
  });

  it('only an explicit Slack subscription sends the task there, even with both manager routes attached', async () => {
    const messages: string[] = [];
    const w = await world({ slack: async (_secret, user, text, beforeSend) => {
      if (!beforeSend?.()) return false;
      expect(user).toBe('U0OWNER'); messages.push(text); return true;
    } });
    try {
      w.store.insertChannel({ id: 'slack', agentId: 'ops1', kind: 'slack', accountId: 'app', secretRef: 'slack', createdAt: 'now', deepLink: 'x' });
      await w.secrets.put('slack', 'fixture');
      w.store.bindMemberIdentity('ops1', OWNER, 'slack', 'U0OWNER');
      w.store.setCronNote('a1', 'old', true, 0);
      const response = await w.f.inject({ method: 'PATCH', url: '/v1/agents/a1/crons/j1', headers: as, payload: { notify: true, destination: 'slack' } });
      expect(response.statusCode).toBe(200);
      const run = { lastRunAtMs: Date.now() + 1000, lastRunStatus: 'ok' };
      taskRuns(w.provider, [stored(run), stored(run, { id: 'old', name: 'Old task' })]);
      await w.quick();
      expect(messages).toEqual([expect.stringContaining('Market report')]);
      expect(w.sent.map(s => s.body.text)).toEqual([expect.stringContaining('Old task')]);
    } finally { await w.f.close(); }
  });

  it.each(['owner', 'runtime', 'host settings', 'stopped', 'rename'])('rechecks %s after a delayed task-store read before sending or consuming notes', async (changed) => {
    const { store, provider, f, sent, quick } = await world();
    try {
      store.setCronNote('a1', 'j1', true, 0);
      taskRuns(provider, [stored({ lastRunAtMs: 5000, lastRunStatus: 'ok' })]);
      const exec = provider.execShell.bind(provider);
      provider.execShell = async (...args) => {
        const result = await exec(...args);
        const db = (store as unknown as { db: Database.Database }).db;
        if (changed === 'owner') db.prepare('UPDATE agents SET owner_id = ? WHERE id = ?').run('user-new-owner', 'a1');
        if (changed === 'runtime') store.setAgentRuntimeRef('a1', 'mock://replacement');
        if (changed === 'host settings') db.prepare('UPDATE hosts SET settings_json = ? WHERE id = ?').run('{"endpoint":"replacement"}', 'h1');
        if (changed === 'stopped') store.setAgentState('a1', 'STOPPED');
        if (changed === 'rename') db.prepare('UPDATE agents SET name = ? WHERE id = ?').run('Garden', 'a1');
        return result;
      };
      await quick();
      expect(sent).toHaveLength(changed === 'rename' ? 1 : 0);
      expect(store.cronNotes('a1')[0]!.seenRunMs).toBe(changed === 'rename' ? 5000 : undefined);
    } finally { await f.close(); }
  });

  it('rechecks ownership after asynchronous bot-token lookup without consuming the stale note', async () => {
    const { store, provider, secrets, f, sent, quick } = await world();
    try {
      store.setCronNote('a1', 'j1', true, 0);
      provider.shellAnswers.set('readCronStore', storeRead([stored({ lastRunAtMs: 5000, lastRunStatus: 'ok' })]));
      const get = secrets.get.bind(secrets);
      secrets.get = async (ref) => {
        const value = await get(ref);
        (store as unknown as { db: Database.Database }).db.prepare('UPDATE agents SET owner_id = ? WHERE id = ?').run('user-new-owner', 'a1');
        return value;
      };
      await quick();
      expect(sent).toHaveLength(0);
      expect(store.cronNotes('a1')[0]!.seenRunMs).toBeUndefined();
    } finally { await f.close(); }
  });

  it('does not send or consume later notes when ownership changes while the first send is pending', async () => {
    let change: () => void = () => {};
    const { store, provider, f, sent, quick } = await world({ afterPush: () => change() });
    try {
      change = () => { (store as unknown as { db: Database.Database }).db.prepare('UPDATE agents SET owner_id = ? WHERE id = ?').run('user-new-owner', 'a1'); };
      store.setCronNote('a1', 'j1', true, 0); store.setCronNote('a1', 'j2', true, 0);
      provider.shellAnswers.set('readCronStore', storeRead([
        stored({ lastRunAtMs: 5000, lastRunStatus: 'ok' }),
        stored({ lastRunAtMs: 6000, lastRunStatus: 'ok' }, { id: 'j2', name: 'Second report' }),
      ]));
      await quick();
      expect(sent).toHaveLength(1);
      expect(store.cronNotes('a1')).toEqual([{ jobId: 'j1', sinceMs: 0, seenRunMs: 5000 }, { jobId: 'j2', sinceMs: 0 }]);
    } finally { await f.close(); }
  });

  it('does not retarget tasks after ownership changes during the CLI list', async () => {
    const { store, provider, f, quick } = await world();
    try {
      const implicit = stored(undefined, { sessionTarget: 'isolated', sessionKey: undefined });
      provider.shellAnswers.set('readCronStore', storeRead([implicit]));
      provider.execResponses.set('cron list', storeRead([implicit]));
      const exec = provider.exec.bind(provider);
      provider.exec = async (...args) => {
        const result = await exec(...args);
        if (args[1][0] === 'cron' && args[1][1] === 'list') {
          (store as unknown as { db: Database.Database }).db.prepare('UPDATE agents SET owner_id = ? WHERE id = ?').run('user-new-owner', 'a1');
        }
        return result;
      };
      await quick();
      expect(provider.execLog.some((a) => a[0] === 'cron' && a[1] === 'edit')).toBe(false);
      expect(provider.execLog.some((a) => a[0] === 'gateway' && a.includes('sessions.create'))).toBe(false);
    } finally { await f.close(); }
  });

  it.each(['list', 'config read'])('stops the daily maintenance pass after ownership changes during %s', async (phase) => {
    const { store, provider, f, routes } = await world();
    try {
      provider.execResponses.set('cron list', storeRead([]));
      const changed = () => { (store as unknown as { db: Database.Database }).db.prepare('UPDATE agents SET owner_id = ? WHERE id = ?').run('user-new-owner', 'a1'); };
      const exec = provider.exec.bind(provider), shell = provider.execShell.bind(provider);
      provider.exec = async (...args) => {
        const result = await exec(...args);
        if (phase === 'list' && args[1][0] === 'cron' && args[1][1] === 'list') changed();
        return result;
      };
      provider.execShell = async (...args) => {
        const result = await shell(...args);
        if (phase === 'config read' && args[1].includes('ownerAllowFrom')) changed();
        return { ...result, stdout: '[]' };
      };
      await routes.services.schedules.sweeps.retargetCronSweep();
      expect(store.getAgent('a1')!.ownerId).toBe('user-new-owner');
      expect(provider.execLog.some((a) => a[0] === 'config' && a[1] === 'set')).toBe(false);
      expect(provider.execLog.some((a) => a[0] === 'cron' && a[1] === 'edit')).toBe(false);
    } finally { await f.close(); }
  });

  it('turned on for a task, each new run is told once on the owner\'s Telegram, with a link and not the result', async () => {
    const { store, provider, f, sent, quick } = await world();
    try {
      provider.execResponses.set('cron list', { code: 0, stderr: '', stdout: JSON.stringify({ jobs: [stored(undefined)] }) });
      const before = await f.inject({ method: 'GET', url: '/v1/agents/a1/crons', headers: as });
      expect(before.json()).toMatchObject({ notes: [], noteReach: true });

      const on = await f.inject({ method: 'PATCH', url: '/v1/agents/a1/crons/j1', headers: as, payload: { notify: true } });
      expect(on.json()).toEqual({ ok: true, notify: true });
      // Hatchabot's own setting: the task itself is not touched, no CLI starts.
      expect(provider.execLog.filter((a) => a[0] === 'cron' && a[1] !== 'list')).toEqual([]);
      expect((await f.inject({ method: 'GET', url: '/v1/agents/a1/crons', headers: as })).json().notes).toEqual(['j1']);

      // A run from before it was turned on: not told.
      provider.shellAnswers.set('readCronStore', storeRead([stored({ lastRunAtMs: Date.now() - 3_600_000, lastRunStatus: 'ok' })]));
      await quick();
      expect(sent).toEqual([]);

      // A run since: one note.
      const t1 = Date.now() + 1_000;
      provider.shellAnswers.set('readCronStore', storeRead([stored({ lastRunAtMs: t1, lastRunStatus: 'ok' })]));
      await quick();
      expect(sent).toHaveLength(1);
      expect(sent[0]!.url).toBe(`https://api.telegram.org/bot${BOT}/sendMessage`);
      expect(sent[0]!.body).toMatchObject({ chat_id: TG_ID, disable_web_page_preview: true });
      expect(sent[0]!.body.text).toBe('"Market report" from Kitchen has run.\n\nRead it in Hatchabot: https://box.example.org/#console=kitchen');
      expect(String(sent[0]!.body.text)).not.toContain('Write the market report');
      expect(store.listEvents(['a1']).some((e) => e.event === 'cron.noted')).toBe(true);

      // The same run on the next pass: nothing more.
      await quick();
      expect(sent).toHaveLength(1);
      // A failed run: told as failed. A skipped one: not told.
      provider.shellAnswers.set('readCronStore', storeRead([stored({ lastRunAtMs: t1 + 1_000, lastRunStatus: 'error' })]));
      await quick();
      expect(sent[1]!.body.text).toMatch(/^"Market report" from Kitchen ran, but failed\.\n\nSee what went wrong in Hatchabot: /);
      provider.shellAnswers.set('readCronStore', storeRead([stored({ lastRunAtMs: t1 + 2_000, lastRunStatus: 'skipped' })]));
      await quick();
      expect(sent).toHaveLength(2);
      // No CLI was started for any of it.
      expect(provider.execLog.filter((a) => a[0] === 'cron' && a[1] !== 'list')).toEqual([]);

      // Turned off: no more.
      await f.inject({ method: 'PATCH', url: '/v1/agents/a1/crons/j1', headers: as, payload: { notify: false } });
      provider.shellAnswers.set('readCronStore', storeRead([stored({ lastRunAtMs: t1 + 3_000, lastRunStatus: 'ok' })]));
      await quick();
      expect(sent).toHaveLength(2);
      expect(store.cronNotes('a1')).toEqual([]);
    } finally { await f.close(); }
  });

  it('a new task can be asked for with it on; deleting a task, or the agent removing it, forgets the setting', async () => {
    const { store, provider, f, routes } = await world();
    try {
      provider.execResponses.set('cron add', { code: 0, stdout: '{"id":"menu-1"}', stderr: '' });
      const made = await f.inject({ method: 'POST', url: '/v1/agents/a1/crons', headers: as, payload: { name: 'Market report', cron: '0 8 * * 1-5', message: 'Write it.', notify: true } });
      expect(made.statusCode).toBe(201);
      expect(made.json()).toMatchObject({ created: true, id: 'menu-1', notify: true });
      expect(store.cronNotes('a1').map((n) => n.jobId)).toEqual(['menu-1']);

      provider.execResponses.set('cron rm', { code: 0, stdout: '', stderr: '' });
      expect((await f.inject({ method: 'DELETE', url: '/v1/agents/a1/crons/menu-1', headers: as })).statusCode).toBe(200);
      expect(store.cronNotes('a1')).toEqual([]);

      // Removed by the agent itself: the next pass forgets it — but an empty list forgets nothing.
      // Turned on a second before the passes: a pass forgets only a note older than its read
      // (forgetCronNote), and one whose read began in the note's own millisecond kept it (HB-1764).
      // Each pass waits for 'a1' to be free (a pass skips a reserved agent) and is held to have
      // read its task store, so a pass that skipped it cannot pass for one that kept the note.
      store.setCronNote('a1', 'j1', true, Date.now() - 1_000);
      const storeReads = () => provider.execLog.filter((e) => e[0] === 'sh' && findShellOperation(e[1]!, 'container')?.name === 'readCronStore').length;
      const pass = async () => {
        await busyDone('a1');
        const before = storeReads();
        await routes.services.schedules.sweeps.quickCronRetarget();
        expect(storeReads()).toBeGreaterThan(before);
      };
      provider.shellAnswers.set('readCronStore', storeRead([]));
      await pass();
      expect(store.cronNotes('a1').map((n) => n.jobId)).toEqual(['j1']);
      provider.shellAnswers.set('readCronStore', storeRead([stored(undefined, { id: 'j2' })]));
      await pass();
      expect(store.cronNotes('a1')).toEqual([]);
      // A deleted agent leaves no setting behind.
      store.setCronNote('a1', 'j2', true, Date.now());
      store.scrubAgentResidue('a1');
      expect(store.cronNotes('a1')).toEqual([]);
    } finally { await f.close(); }
  });

  /** OpenClaw's scheduler as `cron run`, `rm`, `list` and `runs` show it: a one-time task that has run well is deleted, and its history stays. */
  function scheduler(provider: MockProvider, version: '2026.6.11' | '2026.9.8' = '2026.6.11') {
    // Asked for the runs of a task that is gone and has none: 2026.6.11 gives an empty list, 2026.9.8 (its respondCronJobNotFound) an error.
    const runsOf = (id: string) => (version === '2026.9.8' && !jobs.has(id) && !history.has(id)
      ? { code: 1, stdout: '', stderr: `Automation not found: ${id}` } : ok({ entries: history.get(id) ?? [] }));
    const jobs = new Map<string, Record<string, any>>(), history = new Map<string, Array<Record<string, unknown>>>();
    const g = {
      historyFails: undefined as string | undefined,
      asked: 0,
      /** Runs as its history is read. */
      onAsked: undefined as (() => void) | undefined,
      put: (over: Record<string, unknown> = {}) => { const j = stored(undefined, over); jobs.set(j.id, j); show(); },
      /** Its run, well (or not), at `at`. */
      run: (id: string, status: 'ok' | 'error' = 'ok', at = Date.now() + 1) => {
        const j = jobs.get(id)!;
        history.set(id, [...(history.get(id) ?? []), { ts: at + 5, jobId: id, action: 'finished', status, runAtMs: at }]);
        if (j.schedule?.kind === 'at' && status === 'ok') jobs.delete(id);
        else jobs.set(id, { ...j, state: { lastRunAtMs: at, lastRunStatus: status } });
        show();
      },
      remove: (id: string) => { jobs.delete(id); show(); },
    };
    const show = () => taskRuns(provider, [...jobs.values()]);
    const ok = (body: unknown) => ({ code: 0, stderr: '', stdout: JSON.stringify(body) });
    const exec = provider.exec.bind(provider);
    provider.exec = async (...args) => {
      const [, argv] = args;
      if (argv[0] !== 'cron') return exec(...args);
      if (argv[1] === 'list') return ok({ jobs: [...jobs.values()] });
      if (argv[1] === 'run') { g.run(argv[2]!); return ok({}); }
      if (argv[1] === 'rm') { g.remove(argv[2]!); return ok({}); }
      if (argv[1] === 'runs') { g.asked++; g.onAsked?.(); return g.historyFails ? { code: 1, stdout: '', stderr: g.historyFails } : runsOf(argv[3]!); }
      return exec(...args);
    };
    show();
    return g;
  }
  /** A one-time reminder, for tomorrow unless `at` is given. */
  const once = (over: Record<string, unknown> = {}, at = Date.now() + 86_400_000) => ({ id: 'r1', name: 'Call the dentist', schedule: { kind: 'at', at: new Date(at).toISOString() }, ...over });
  const RAN = '"Call the dentist" from Kitchen has run.\n\nRead it in Hatchabot: https://box.example.org/#console=kitchen';
  /** The box ticked a second ago, as a run after it is one it asked about. */
  const tick = async (w: Awaited<ReturnType<typeof world>>, id = 'r1') => {
    const on = await w.f.inject({ method: 'PATCH', url: `/v1/agents/a1/crons/${id}`, headers: as, payload: { notify: true } });
    expect(on.json()).toEqual({ ok: true, notify: true });
    (w.store as unknown as { db: Database.Database }).db.prepare('UPDATE cron_notes SET since_ms = since_ms - 1000').run();
  };
  const texts = (w: Awaited<ReturnType<typeof world>>) => w.sent.map((s) => s.body.text);

  describe.each(['2026.6.11', '2026.9.8'] as const)('a one-time reminder, which OpenClaw %s deletes once it has run (HB-2120)', (version) => {
    it.each([['beside a daily task', true], ['the only task', false]])('%s: told once when it has run, and then forgotten', async (_what, beside) => {
      const w = await world(), g = scheduler(w.provider, version);
      try {
        if (beside) g.put();
        g.put(once());
        await tick(w);
        await w.quick();
        expect(texts(w)).toEqual([]);
        g.run('r1');
        await w.quick(); await w.quick();
        expect(texts(w)).toEqual([RAN]);
        expect(w.store.cronNotes('a1')).toEqual([]);
        expect(w.store.listEvents(['a1']).filter((e) => e.event === 'cron.noted').map((e) => e.detail)).toEqual([{ task: 'Call the dentist', status: 'ok', told: true }]);
        expect(g.asked).toBe(1);
      } finally { await w.f.close(); }
    });

    it('ticked and run between two looks, or while Hatchabot was not running: told once after it is back', async () => {
      const db = new Database(':memory:');
      const w = await world({ db }), g = scheduler(w.provider, version);
      g.put(once());
      await tick(w);
      await w.f.close();
      g.run('r1', 'ok', Date.now() - 100);
      const back = await world({ db, again: w });
      try {
        await back.quick(); await back.quick();
        expect(texts(back)).toEqual([RAN]);
      } finally { await back.f.close(); }
      // Stopped again after the run was claimed, before the setting went: not told a second time.
      back.store.setCronNote('a1', 'r1', true, Date.now() - 2_000);
      back.store.cronMarks.setCronNoteOnce('a1', 'r1', 'Call the dentist');
      const run = JSON.parse((await w.provider.exec('', ['cron', 'runs', '--id', 'r1'])).stdout).entries[0].runAtMs;
      expect(back.store.markCronNoted('a1', 'r1', run)).toBe(true);
      const third = await world({ db, again: w });
      try {
        await third.quick();
        expect(texts(third)).toEqual([]);
        expect(third.store.cronNotes('a1')).toEqual([]);
      } finally { await third.f.close(); db.close(); }
    });

    it('used up by Run now before its time: its run is told', async () => {
      const w = await world(), g = scheduler(w.provider, version);
      try {
        g.put(once());
        await tick(w);
        expect((await w.f.inject({ method: 'POST', url: '/v1/agents/a1/crons/r1/run', headers: as })).statusCode).toBeLessThan(300);
        await busyDone('a1');
        await w.quick(); await w.quick();
        expect(texts(w)).toEqual([RAN]);
      } finally { await w.f.close(); }
    });

    it.each([
      ['in Hatchabot', async (w: Awaited<ReturnType<typeof world>>) => { expect((await w.f.inject({ method: 'DELETE', url: '/v1/agents/a1/crons/r1', headers: as })).statusCode).toBe(200); }],
      ['in its chat', async (_w: unknown, g: ReturnType<typeof scheduler>) => g.remove('r1')],
      ['in its chat, after a run that failed and was told', async (w: Awaited<ReturnType<typeof world>>, g: ReturnType<typeof scheduler>) => { g.run('r1', 'error'); await w.quick(); g.remove('r1'); }],
    ])('deleted by a person %s: no note that it has run, and the setting goes', async (what, remove) => {
      const w = await world(), g = scheduler(w.provider, version);
      try {
        // Its time has passed by the look: that alone is not a run.
        g.put(once({}, Date.now() - 1));
        await tick(w);
        await w.quick();
        await remove(w, g);
        await busyDone('a1');
        await w.quick();
        // 2026.9.8 says the same of a run it is still writing down: believed at the second look.
        await w.quick();
        const asked = g.asked;
        await w.quick();
        expect(g.asked, 'not asked for again').toBe(asked);
        expect(texts(w)).toEqual(what.includes('failed') ? [expect.stringContaining('ran, but failed')] : []);
        expect(w.store.cronNotes('a1')).toEqual([]);
      } finally { await w.f.close(); }
    });

    it('its run is written down only after the first look: told at the next', async () => {
      const w = await world(), g = scheduler(w.provider, version);
      try {
        g.put(once());
        await tick(w);
        g.historyFails = 'Automation not found: r1';
        g.run('r1');
        await w.quick();
        g.historyFails = undefined;
        await w.quick(); await w.quick();
        expect(texts(w)).toEqual([RAN]);
      } finally { await w.f.close(); }
    });

    it('its history cannot be read: asked again at the next look, and given up after a day', async () => {
      const w = await world(), g = scheduler(w.provider, version);
      try {
        g.put(once()); g.put(once({ id: 'r2', name: 'Water the plants' }));
        await tick(w); await tick(w, 'r2');
        g.historyFails = 'gateway closed';
        g.run('r1');
        await w.quick();
        expect(texts(w)).toEqual([]);
        g.historyFails = undefined;
        await w.quick();
        expect(texts(w)).toEqual([RAN]);
        g.historyFails = 'gateway closed';
        g.run('r2');
        await w.quick();
        expect(w.store.cronNotes('a1').map((n) => n.jobId)).toEqual(['r2']);
        (w.store as unknown as { db: Database.Database }).db.prepare('UPDATE cron_notes SET gone_at_ms = gone_at_ms - 86400001').run();
        await w.quick();
        expect(texts(w)).toEqual([RAN]);
        expect(w.store.cronNotes('a1')).toEqual([]);
      } finally { await w.f.close(); }
    });

    it('an empty read of the store does not make a reminder still to come a deleted one', async () => {
      const w = await world(), g = scheduler(w.provider, version);
      try {
        g.put(once());
        await tick(w);
        taskRuns(w.provider, []);
        await w.quick();
        g.put(once());
        await w.quick();
        g.run('r1');
        await w.quick();
        expect(texts(w)).toEqual([RAN]);
      } finally { await w.f.close(); }
    });

    it('the agent is deleted while its history is read: nothing is sent', async () => {
      const w = await world(), g = scheduler(w.provider, version);
      try {
        g.put(once());
        await tick(w);
        g.run('r1');
        g.onAsked = () => w.store.setAgentState('a1', 'DELETING');
        await w.quick();
        expect(g.asked).toBe(1);
        expect(texts(w)).toEqual([]);
      } finally { await w.f.close(); }
    });

    it('one ticked before the upgrade is known from the first look on; one made a daily task since is not a reminder any more', async () => {
      const db = new Database(':memory:');
      new Store(db, SCHEMA_STEPS.slice(0, 162)); // v2.212.0
      db.exec("INSERT INTO cron_notes (agent_id, job_id, since_ms) VALUES ('a1', 'r1', 0), ('a1', 'r2', 0)");
      const w = await world({ db }), g = scheduler(w.provider, version);
      try {
        g.put(once()); g.put(once({ id: 'r2', name: 'Water the plants' }));
        await w.quick();
        g.put(once({ id: 'r2', name: 'Water the plants', schedule: { kind: 'cron', expr: '0 8 * * *' } }));
        await w.quick();
        g.run('r1'); g.run('r2'); g.remove('r2'); g.put();
        await w.quick();
        expect(texts(w)).toEqual([RAN]);
        expect(w.store.cronNotes('a1')).toEqual([]);
      } finally { await w.f.close(); db.close(); }
    });
  });

  it('with no bot to reach the owner, the list says so and nothing is sent', async () => {
    const { store, provider, f, sent, quick } = await world({ bot: false });
    provider.execResponses.set('cron list', { code: 0, stderr: '', stdout: JSON.stringify({ jobs: [stored(undefined)] }) });
    expect((await f.inject({ method: 'GET', url: '/v1/agents/a1/crons', headers: as })).json().noteReach).toBe(false);
    store.setCronNote('a1', 'j1', true, Date.now() - 10_000);
    provider.shellAnswers.set('readCronStore', storeRead([stored({ lastRunAtMs: Date.now(), lastRunStatus: 'ok' })]));
    await quick();
    expect(sent).toEqual([]);
    const ev = store.listEvents(['a1']).find((e) => e.event === 'cron.noted');
    expect(ev?.detail).toMatchObject({ told: false });
  });

  it('only the agent\'s owner can turn it on, with a true or false', async () => {
    const { f } = await world();
    const other = await f.inject({ method: 'PATCH', url: '/v1/agents/a1/crons/j1', headers: { 'x-hatchabot-owner': 'user-someone-else' }, payload: { notify: true } });
    expect(other.statusCode).toBe(404);
    expect((await f.inject({ method: 'PATCH', url: '/v1/agents/a1/crons/j1', headers: as, payload: { notify: 'yes' } })).statusCode).toBe(400);
  });

  it('has an hourly budget of its own', () => {
    expect(TASK_NOTES_PER_HOUR).toBeGreaterThan(0);
  });
});

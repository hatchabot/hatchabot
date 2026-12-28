import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it, onTestFinished } from 'vitest';
import { chatHousehold, MARIA } from './helpers/chatHousehold.js';
import { onCommand } from './helpers/modelCommands.js';
import { until } from './helpers/until.js';

/**
 * A daily task asked for in an agent's Telegram chat, once the agent has another bot (HB-2141). OpenClaw's task tool
 * writes the chat it was asked in into the task: the app, the person AND the bot (`delivery.accountId`). It sends
 * nothing through a bot that is not in the agent's config, so the results stopped for good.
 */
const MARIA_ID = '10001';
type Job = Record<string, any>;

/** The household, with one agent's tasks as its gateway keeps them, `cron add` and `cron edit` as OpenClaw applies them. */
async function household() {
  const h = await chatHousehold();
  const tasks: Job[] = [];
  const told = () => h.provider.shellAnswers.set('readCronStore', { code: 0, stderr: '', stdout: JSON.stringify({ jobs: tasks }) });
  told();
  const option = (argv: string[], name: string) => { const i = argv.indexOf(name); return i < 0 ? undefined : argv[i + 1]; };
  const deliver = (job: Job, argv: string[]) => {
    const d = job.delivery ??= {};
    for (const [flag, key] of [['--clear-channel', 'channel'], ['--clear-to', 'to'], ['--clear-account', 'accountId'], ['--clear-thread-id', 'threadId']] as const) if (argv.includes(flag)) delete d[key];
    for (const [flag, key] of [['--channel', 'channel'], ['--to', 'to'], ['--account', 'accountId']] as const) if (option(argv, flag)) d[key] = option(argv, flag);
    if (argv.includes('--announce')) d.mode = 'announce';
    if (argv.includes('--no-deliver')) d.mode = 'none';
  };
  onCommand(h.provider, (argv) => {
    if (argv[0] !== 'cron') return;
    if (argv[1] === 'list') return { code: 0, stdout: JSON.stringify({ jobs: tasks }), stderr: '' };
    if (argv[1] === 'add') {
      const job: Job = { id: `t${tasks.length + 1}`, name: option(argv, '--name'), enabled: !argv.includes('--disabled'), sessionTarget: 'isolated', schedule: { kind: 'cron', expr: option(argv, '--cron') }, payload: { kind: 'agentTurn', message: option(argv, '--message') }, updatedAtMs: 1 };
      deliver(job, argv); tasks.push(job); told();
      return { code: 0, stdout: JSON.stringify(job), stderr: '' };
    }
    if (argv[1] === 'edit') { const job = tasks.find((j) => j.id === argv[2])!; deliver(job, argv); job.updatedAtMs++; told(); return { code: 0, stdout: '{}', stderr: '' }; }
    return;
  });
  /** The bot a task's result reaches Maria from: the one it names, else the agent's own; one not in the agent's config sends nothing. */
  const arrives = (id: string, name: string) => {
    const { delivery: d } = tasks.find((j) => j.name === name)!;
    const here = Object.keys(h.cfg(id).channels.telegram.accounts);
    const from: string = d.accountId ?? here[0];
    return d.mode === 'announce' && d.channel === 'telegram' && /(^|:)10001$/.test(d.to) && here.some((b) => b.toLowerCase() === from.toLowerCase())
      ? `from ${from}` : `not at all: no bot token for ${from}`;
  };
  const { sweeps } = h.routes.services.schedules;
  /** Maria's agent on its first bot, linked, with a task of each kind: asked for in its chat, and made on its Schedule tab. */
  const withTasks = async () => {
    await h.ask('POST', '/v1/pool', { token: '1:made-up' });
    const id = await h.make('Family Planner');
    expect(h.dm(id, 'telegram', MARIA_ID, 'maria')).toBe('asked');
    await until('Maria to be linked', () => h.store.memberIdentities(id, MARIA).telegram === MARIA_ID);
    tasks.push({ id: 'chat', name: 'Asked in its chat', enabled: true, sessionTarget: 'isolated', schedule: { kind: 'cron', expr: '0 8 * * *', tz: 'America/New_York' }, payload: { kind: 'agentTurn', message: 'Say what is on today.' },
      delivery: { mode: 'announce', to: `telegram:${MARIA_ID}`, channel: 'telegram', accountId: 'bot_1_bot' }, updatedAtMs: 1 });
    told();
    await h.ask('POST', `/v1/agents/${id}/crons`, { name: 'Made on the Schedule tab', message: 'Say what is on today.', cron: '0 8 * * *' });
    expect([arrives(id, 'Asked in its chat'), arrives(id, 'Made on the Schedule tab')]).toEqual(['from bot_1_bot', 'from bot_1_bot']);
    return id;
  };
  return { ...h, tasks, told, sweeps, arrives, withTasks, bot: (id: string) => h.store.getChannelForAgent(id, 'telegram')!.accountId };
}

it('after Change bot, a daily task asked for in the chat comes from the new bot', async () => {
  const h = await household();
  const id = await h.withTasks();
  await h.ask('POST', '/v1/pool', { token: '2:made-up' });
  await h.rebuiltBy(id, 'POST', '/channel/swap');
  expect(h.bot(id)).toBe('bot_2_bot');
  expect(h.arrives(id, 'Asked in its chat')).toBe('not at all: no bot token for bot_1_bot');
  await h.sweeps.quickCronRetarget(); // every five minutes
  expect([h.arrives(id, 'Asked in its chat'), h.arrives(id, 'Made on the Schedule tab')]).toEqual(['from bot_2_bot', 'from bot_2_bot']);
});

it('and after an Archive and Unarchive that comes back on another bot', async () => {
  const h = await household();
  const id = await h.withTasks();
  await h.ask('POST', `/v1/agents/${id}/archive`, {});
  expect(h.bot(await h.make('Meal Planner'))).toBe('bot_1_bot'); // a new agent takes the bot it gave back
  await h.ask('POST', '/v1/pool', { token: '2:made-up' });
  await h.rebuiltBy(id, 'POST', '/restore');
  expect(h.bot(id)).toBe('bot_2_bot');
  await h.sweeps.retargetCronSweep(); // after its start, and daily
  expect(h.arrives(id, 'Asked in its chat')).toBe('from bot_2_bot');
});

it('a task adopted from a hand-built OpenClaw, which named its bots as its owner liked, comes from the agent\'s bot', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tasks-adopt-'));
  const before = [process.env.OPENCLAW_CONFIG, process.env.OPENCLAW_STATE_DB];
  onTestFinished(() => {
    rmSync(root, { recursive: true, force: true });
    for (const [i, name] of ['OPENCLAW_CONFIG', 'OPENCLAW_STATE_DB'].entries()) { if (before[i] === undefined) delete process.env[name]; else process.env[name] = before[i]; }
  });
  const workspace = join(root, 'workspace-garden');
  mkdirSync(workspace);
  for (const f of ['SOUL.md', 'AGENTS.md', 'MEMORY.md']) writeFileSync(join(workspace, f), '# Garden\n');
  writeFileSync(process.env.OPENCLAW_CONFIG = join(root, 'openclaw.json'), JSON.stringify({
    agents: { list: [{ id: 'garden', workspace }] }, bindings: [{ agentId: 'garden', match: { channel: 'telegram', accountId: 'garden' } }],
    channels: { telegram: { enabled: true, accounts: { garden: { botToken: '1:made-up', enabled: false, allowFrom: [MARIA_ID] } } } },
  }));
  const state = new Database(process.env.OPENCLAW_STATE_DB = join(root, 'state.sqlite'));
  state.exec('CREATE TABLE cron_jobs (job_id TEXT, agent_id TEXT, declaration_key TEXT, job_json TEXT, updated_at INTEGER)');
  state.prepare('INSERT INTO cron_jobs VALUES (?,?,?,?,?)').run('s0', 'garden', null, JSON.stringify({
    name: 'Watering', enabled: true, sessionTarget: 'isolated', schedule: { kind: 'cron', expr: '0 7 * * *' }, payload: { kind: 'agentTurn', message: 'Say what needs water.' },
    delivery: { mode: 'announce', to: `telegram:${MARIA_ID}`, channel: 'telegram', accountId: 'garden' } }), 1);
  state.close();

  const h = await household();
  await h.ask('POST', '/v1/pool', { token: '1:made-up' }); // the bot it had, taken over
  const id = await h.make('Garden Advisor');
  expect(h.dm(id, 'telegram', MARIA_ID, 'maria')).toBe('asked');
  await until('Maria to be linked', () => h.store.memberIdentities(id, MARIA).telegram === MARIA_ID);
  const adopt = () => h.ask('POST', `/v1/agents/${id}/adopt-workspace`, { path: workspace });
  expect((await adopt()).crons).toEqual({ total: 1, carried: 1, failed: 0 });
  await h.sweeps.quickCronRetarget();
  expect(h.arrives(id, 'Watering')).toBe('from bot_1_bot');
  // Adopted again: its copy is known, and not made twice.
  expect((await adopt()).crons).toEqual({ total: 1, carried: 1, failed: 0 });
  expect(h.tasks.map((t) => t.name)).toEqual(['Watering']);
});

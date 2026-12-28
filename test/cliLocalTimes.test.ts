/**
 * The command line's times are this machine's own (HB-2195): `hatchabot
 * tasks`, its runs, `events` and `files` cut the ISO stamp, which is UTC's, and
 * did not say so. In New York a reminder for 20:30 on the 28th was listed for
 * 01:30 on the 29th. The real CLI in a child process against a fake server,
 * as test/cliOperations.test.ts does.
 */
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathEntry, scriptEnv } from './helpers/scriptEnv.js';
import { limitsCheckLine } from '../src/doctor.js';

const home = mkdtempSync(join(tmpdir(), 'hb-cli-times-'));
const AGENT = { role: 'owner', id: 'agent-0001-test', name: 'Test Agent', slug: 'test-agent', hostId: 'h1', state: 'RUNNING', runtimeRef: 'fixture-runtime-1' };
const crons = `/v1/agents/${AGENT.id}/crons`;
const EVENING = '2026-12-28T20:30:15-05:00'; // the 29th, in UTC
const answers: Record<string, unknown> = {
  'GET /v1/config': { authMode: 'accounts' },
  'GET /v1/agents': [AGENT],
  'GET /v1/agents?all=1': [AGENT],
  'GET /v1/hosts': [{ id: 'h1', name: 'box', kind: 'local' }],
  [`GET ${crons}`]: { crons: [{ id: 'job-dentist', name: 'Dentist', enabled: true, scheduleKind: 'at', atMs: Date.parse(EVENING), nextRunAtMs: Date.parse(EVENING), message: 'Remind me to call' }] },
  [`GET ${crons}/job-dentist/runs?limit=5`]: { runs: [{ runAtMs: Date.parse(EVENING), status: 'ok', durationMs: 4000, summary: 'Reminded.' }] },
  [`GET /v1/agents/${AGENT.id}/events?limit=40`]: { agent: AGENT.name, state: 'RUNNING', events: [{ at: new Date(EVENING).toISOString(), label: 'rebuilt' }] },
  [`GET /v1/agents/${AGENT.id}/fs?path=`]: { path: '', entries: [{ name: 'notes.md', type: 'file', size: 12, mtime: new Date(EVENING).toISOString() }] },
  'GET /v1/rebuild-policy': { policy: 'auto', policies: ['required-only', 'auto', 'manual'], quietHours: '3-5', quietZone: 'America/Toronto', maxAgeDays: 30, maxAgeMost: 365 },
  'GET /v1/rebuild-concurrency': { atOnce: 6, max: 12, queued: 0, running: 0 },
  [`POST ${crons}`]: { created: true, id: 'job-breakfast', tz: 'America/Toronto' },
};
let server: Server, base = '', binEntry = '';
beforeAll(async () => {
  const bin = join(home, 'bin');
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, 'node'));
  binEntry = pathEntry(bin);
  server = createServer((req, res) => {
    const json = answers[`${req.method} ${req.url}`];
    res.writeHead(json ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(json ?? { error: `no fake for ${req.method} ${req.url}` }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => { server.closeAllConnections(); server.close(); rmSync(home, { recursive: true, force: true }); });

const cli = (...args: string[]): Promise<string> => new Promise((resolve) => {
  execFile(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], {
    cwd: join(__dirname, '..'),
    env: scriptEnv(home, binEntry, { HATCHABOT_URL: base, HATCHABOT_TOKEN: 'made-up-cli-credential', NO_COLOR: '1', TZ: 'America/New_York' }),
    timeout: 60_000,
  }, (_err, stdout, stderr) => resolve(String(stdout) + String(stderr)));
});

it('a one-time task is listed for the day and hour it comes here, with the zone', async () => {
  expect(await cli('tasks', 'Test Agent')).toMatch(/ Dentist +once 2026-12-28 20:30 EST /);
});

it('a run says when it was here, with the zone', async () => {
  expect(await cli('tasks', 'Test Agent', 'runs', 'job-dentist')).toMatch(/^2026-12-28 20:30:15 EST {2}ok in 4s$/m);
});

it('the setup log is by this machine\'s clock', async () => {
  expect(await cli('events', 'Test Agent')).toMatch(/^ {2}2026-12-28 20:30:15 {2}rebuilt$/m);
});

it('its files, and the doctor\'s last limits check, are by this machine\'s clock', async () => {
  expect(await cli('files', 'Test Agent')).toMatch(/ 2026-12-28 20:30 {2}notes\.md$/m);
  vi.stubEnv('TZ', 'America/New_York');
  onTestFinished(() => { vi.unstubAllEnvs(); });
  expect(limitsCheckLine({ at: new Date(EVENING).toISOString(), checked: 3, reasserted: 0, cgroupDrifted: 0, failed: 0, notCovered: 0 }).text).toMatch(/^Limits check 2026-12-28 20:30 EST: 3 agents checked/);
});

it('no other line of the command line or the doctor cuts an ISO stamp to a date or a time', () => {
  for (const f of ['cli.ts', 'doctor.ts']) {
    const cut = readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8').split('\n').filter((l) => /(\bat|At|mtime|toISOString\(\))[?!]?\.slice\(0, ?(10|16|19)\)/.test(l));
    expect(cut, f).toEqual([]);
  }
});

it('a new task on a cron expression says the zone it was made in (HB-2193)', async () => {
  expect(await cli('tasks', 'Test Agent', 'add', 'Breakfast', 'list', '--cron', '0 8 * * *', '--message', 'What is there to eat?'))
    .toContain('task "Breakfast list" added (job-brea), its times in America/Toronto — each result is posted to its chat.');
});

it('the quiet hours of automatic rebuilds say whose clocks they are by (HB-2223)', async () => {
  expect(await cli('rebuild-policy')).toContain('rebuild policy: auto  (choices: required-only, auto, manual; quiet hours 3-5, America/Toronto time)');
});

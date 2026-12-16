import { runInNewContext } from 'node:vm';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { STUB } from '../docs/deck/shot-data.mjs';
import { checkReadShape, installRecorder, legacyRequests } from '../scripts/ui-request-stub.mjs';
import { fixtureEnvironment, fixtureHostname, installFixtureHostname } from '../scripts/fixtures/page-server/environment.mjs';
import type { testWorld } from './helpers/testWorld.js';

// Common GET fixtures in scripts/ui/: the fields used by the page, independent
// of their invented values. A populated fleet, machine and source exercise rows too.
const string = expect.any(String), bool = expect.any(Boolean), list = expect.any(Array);
const row = (fields: Record<string, unknown>) => ({
  asymmetricMatch: (rows: unknown) => Array.isArray(rows) && rows.length > 0 &&
    rows.every(item => expect.objectContaining(fields).asymmetricMatch(item)),
});
const number = expect.any(Number);
const contracts = [
  ['/v1/agents', row({ id: string, name: string, role: string, state: string, slug: string, hostId: string })],
  ['/v1/account', { ownerId: string, hostOwner: bool, prefs: expect.any(Object) }],
  ['/v1/ai-profiles', row({ id: string, name: string, vendor: string, kind: string, credential: string, mine: bool, inUse: expect.objectContaining({ mine: expect.any(Number) }) })],
  ['/v1/images', { images: list }],
  ['/v1/backups', { dir: string, run: { status: string }, backups: row({ date: string, hasDb: bool, hasKey: bool, complete: bool, sizeBytes: number,
    volumes: row({ name: string, sizeBytes: number, agentId: 'a1' }) }), keepDays: expect.any(Number), missing: list }],
  ['/v1/backups?latest=1', { backups: row({ date: string, hasDb: bool, hasKey: bool, complete: bool, volumes: [] }), missing: list }],
  ['/v1/connections', { connections: list, ending: list }],
  ['/v1/backups/readiness', { agents: list, newestFresh: bool, staleDays: expect.any(Number) }],
  ['/v1/hosts', row({ id: string, name: string, kind: string, hostname: fixtureHostname, agentCount: expect.any(Number) })],
  ['/v1/proposals', { pending: list, recent: list }],
  ['/v1/agents/a1/members', list],
  ['/v1/usage/spend', { range: string, bucketHours: number, buckets: row({ at: string, tokens: number }), totals: { cost: number }, models: list, choices: list }],
  ['/v1/usage/periods', { period: string, bucketMinutes: number, buckets: list, agents: list, totals: { requests: number }, alerts: list }],
  ['/v1/web-search', { mode: string, active: string, moving: bool, keySet: bool }],
  ['/v1/web-search/usage', { period: { start: string, end: string }, byDay: list, byAgent: list, allowance: { used: number }, cost: { net: number }, active: string }],
  ['/v1/ai-profiles/p1/available-models', { models: expect.arrayContaining([string]), source: string }],
  ['/v1/agents/a1/voice', { status: string }],
  ['/v1/agents/a1/skills', { skills: row({ id: string, selected: bool, version: string }), selected: list, applied: null, pending: bool, managed: bool, canEdit: bool }],
  ['/v1/agents/a1/access', { agentId: string, name: string, state: string, groups: row({ key: string, rows: list }), notChecked: list, summary: { mismatches: number, rows: number } }],
  ['/v1/openclaw/agents', { agents: list }],
  ['/v1/token-health', { generatedAt: string, rows: row({ id: string, agent: string, model: string, flags: list, loops: list }),
    omitted: number, thresholds: { suggestedCap: number, compactNow: number }, actions: list, notes: list }],
] as const;

const home = mkdtempSync(join(tmpdir(), 'ui-contracts-'));
type World = ReturnType<typeof testWorld>;
type Services = Awaited<ReturnType<World['register']>>;
let world: World, services: Services | undefined, restoreHostname: (() => void) | undefined;

async function closeWorld(world?: World, services?: Services) {
  try { await services?.stop(); } finally {
    try { await world?.f.close(); } finally { world?.db.close(); }
  }
}
const window = { fetch, __pageLoops: [], __routes: {} as Record<string, { status: number; body: unknown }> };
const scenarioContext = { window, URLSearchParams, clearTimeout, clearInterval, pollTimer: undefined, Response };
const toolkit = readFileSync('scripts/ui/shared.js', 'utf8');
beforeAll(async () => {
  // A canary inside the fixture models an exported config without touching a real one.
  vi.stubEnv('OPENCLAW_CONFIG', join(home, 'inherited-config'));
  for (const name of Object.keys(process.env)) if (name !== 'VITEST') vi.stubEnv(name, undefined);
  for (const [name, value] of Object.entries(fixtureEnvironment(home))) vi.stubEnv(name, value);
  restoreHostname = installFixtureHostname();
  const { testWorld } = await import('./helpers/testWorld.js');
  const { fresh } = await import('./helpers/oneAgentStore.js');
  world = testWorld({ store: fresh() });
  const backup = join(home, 'backups', '2026-12-01');
  mkdirSync(backup, { recursive: true });
  const { agentArchiveName } = await import('../src/orchestrator/backups/backupFiles.js');
  writeFileSync(join(backup, agentArchiveName(world.store.getAgent('a1')!.runtimeRef!)), 'fixture');
  writeFileSync(join(backup, 'backup-status.json'), JSON.stringify({ state: 'complete', complete: true }));
  services = await world.register();
  runInNewContext(STUB, { window, Response, URLSearchParams });
  installRecorder(window, legacyRequests, checkReadShape);
});
afterAll(async () => {
  try { await closeWorld(world, services); } finally {
    restoreHostname?.();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});

it.each(contracts)('the real route and the click-through both supply %s', async (url, shape) => {
  const real = await world.f.inject({ method: 'GET', url });
  expect(real.statusCode).toBe(200);
  if (url === '/v1/openclaw/agents') expect(real.json().agents).toEqual([
    { id: 'garden-notes', name: 'Garden Notes', workspace: join(home, 'workspace-garden-notes') },
  ]);
  expect(checkReadShape(url, real.json())).toBeUndefined();
  expect(real.json()).toMatchObject(shape);
  const stub = await window.fetch(url);
  expect(stub.status).toBe(real.statusCode);
  expect(await stub.json()).toMatchObject(shape);
});

it('the phone sweep answers its report, proposals, chat and channel setup reads as the routes do', async () => {
  const phone = readFileSync('scripts/ui/phone.js', 'utf8');
  runInNewContext(toolkit + phone + '\nphoneDialogReplies("Homework Helper")', { ...scenarioContext });
  const routes = window.__routes;
  const { provisionRunning } = await import('./helpers/provisionRunning.js');
  const agent = world.store.getAgent('a1')!;
  await provisionRunning(world.provider, {
    agentId: agent.id, slug: agent.slug, previousRef: agent.runtimeRef, env: {},
    workspace: { files: {}, configPatch: { agentId: agent.slug, authMode: 'api-key' } },
  });
  for (const [url, status] of [
    ['/v1/problem-reports/a1', 404], ['/v1/agents/a1/proposals', 200], ['/v1/agents/a1/chat', 200],
    ['/v1/channels/connectors', 200], ['/v1/channels/slack/manifest?name=Homework%20Helper', 200],
  ] as const) {
    const response = await world.f.inject({ method: 'GET', url });
    expect(response.statusCode, url).toBe(status);
    expect(routes['GET ' + url], url).toEqual({ status, body: response.json() });
  }
});

it('the link built by the page carries the name requested for the Slack app', async () => {
  const channels = readFileSync('web/app/channels.js', 'utf8');
  const prefill = channels.match(/async function chanPrefillSlackLink\([\s\S]*?\n}/)![0];
  runInNewContext(toolkit + '\nslackManifestReply("Homework Helper")', { ...scenarioContext });
  const link = { href: 'https://api.slack.com/apps' };
  await runInNewContext(prefill + '\nchanPrefillSlackLink("Homework Helper", { ok: () => true })', {
    $: () => link, api: async (url: string) => (await window.fetch(url)).json(),
  });
  const encoded = new URL(link.href).searchParams.get('manifest_json');
  expect(encoded).toBeTruthy();
  expect(JSON.parse(encoded!).display_information.name).toBe('Homework Helper');
});

it('every populated backup row must be renderable even when its sibling is valid', async () => {
  const body = await (await window.fetch('/v1/backups')).json() as { backups: { volumes: unknown[] }[] };
  const { volumes, ...broken } = body.backups[0]!;
  expect(volumes.length).toBeGreaterThan(0);
  const contract = contracts.find(([url]) => url === '/v1/backups')![1];
  expect({ ...body, backups: [...body.backups, broken] }).not.toMatchObject(contract);
});

it('the profile race registers the accepted rebuild response for each agent', () => {
  const races = readFileSync('scripts/ui/sheet-races.js', 'utf8');
  runInNewContext(toolkit + races + `
    for (const id of ['a1', 'a2']) sheetRace.scriptButton(sheetRace.BUTTONS.find(row => row.btn === 'profileBtn'), id);
  `, { ...scenarioContext, T: {}, v2Close: vi.fn() });
  for (const id of ['a1', 'a2']) {
    expect(window.__routes['POST /v1/agents/' + id + '/rebuild']).toEqual({ status: 202, body: { rebuilding: true } });
  }
});

it('keeps the Vitest marker and stops route services before closing their database', async () => {
  expect(process.env.VITEST).toBeTruthy();
  const order: string[] = [];
  await closeWorld({ f: { close: () => order.push('http') }, db: { close: () => order.push('sqlite') } } as unknown as World,
    { stop: async () => { await Promise.resolve(); order.push('services'); } } as Services);
  expect(order).toEqual(['services', 'http', 'sqlite']);
});

it('the actual pilot fleet serves the saved SOUL.md through the editor route', async () => {
  const { seedPageFleet } = await import('../scripts/fixtures/page-server/fleet.js');
  const { testWorld } = await import('./helpers/testWorld.js');
  const pilot = testWorld();
  let registered: Services | undefined;
  try {
    await seedPageFleet(pilot.store, pilot.provider);
    registered = await pilot.register();
    const file = await pilot.f.inject({ method: 'GET', url: '/v1/agents/a1/files/SOUL.md' });
    expect(file.statusCode).toBe(200);
    expect(file.json()).toEqual({ name: 'SOUL.md', content: 'Garden notebook for this household.' });
    const memory = await pilot.f.inject({ method: 'GET', url: '/v1/agents/a1/files/MEMORY.md' });
    expect(memory.statusCode).toBe(200);
    expect(memory.json()).toEqual({ name: 'MEMORY.md', content: 'The seedlings need water.' });
  } finally { await closeWorld(pilot, registered); }
});

it.each(['household fixture password', undefined])('the password page starts with the credentials this install requires (%s)', async password => {
  const { registerInstallSignIn } = await import('../src/api/routes.js');
  const { testWorld } = await import('./helpers/testWorld.js');
  const pilot = testWorld();
  let registered: Services | undefined;
  try {
    const signIn = await registerInstallSignIn(pilot.f, { mode: 'password', password, secret: Buffer.alloc(32, 3) });
    registered = await pilot.register(signIn);
    const config = await pilot.f.inject('/v1/config');
    expect(config.json().signInRequired).toBe(!!password);
    expect(config.headers['cache-control']).toContain('no-store');
    let cookie = '';
    if (password) {
      expect((await pilot.f.inject('/v1/pool')).statusCode).toBe(401);
      const login = await pilot.f.inject({ method: 'POST', url: '/v1/login', payload: { password } });
      expect(login.statusCode).toBe(200);
      cookie = login.cookies.map(c => c.name + '=' + c.value).join('; ');
      expect(cookie).toBeTruthy();
    }
    for (const url of ['/v1/config', '/v1/account', '/v1/pool', '/v1/proposals']) {
      const response = await pilot.f.inject({ url, headers: { cookie } });
      expect(response.statusCode, url).toBe(200);
      if (url === '/v1/config') expect(response.json().signInRequired).toBeFalsy();
    }
  } finally { await closeWorld(pilot, registered); }
});

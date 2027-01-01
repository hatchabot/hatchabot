import { afterAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathEntry, readerHome } from './helpers/scriptEnv.js';
import { agentsFilter, appSourceArg, pairingTargets, pickProfile } from '../src/cli.js';

/**
 * The command line's own rules: git addresses as typed, which agents a bare
 * command asks about, and how switch-source and adopt read their arguments.
 * First written for the deep audit of v2.166.2 (2026-10-24), the CLI's part
 * of the runtime group. The real CLI runs in a child process against a made-up server
 * (test/support/cliFetchFixture.mjs answers fetch and refuses anything
 * else), with a temporary HOME and a PATH holding nothing.
 */

const sandbox = readerHome('hb-cli-audit-');
const emptyPath = pathEntry(mkdtempSync(join(sandbox, 'bin-')));
const work = mkdtempSync(join(sandbox, 'work-'));
afterAll(() => rmSync(sandbox, { recursive: true, force: true }));

interface Route { path: string; method?: string; status?: number; reply?: unknown; replies?: Array<{ reply: unknown }> }
interface Seen { path: string; method: string; body?: any }
const base: Route[] = [{ path: '/v1/config', reply: { authMode: 'password' } }];

function cli(routes: Route[], args: string[], env: Record<string, string> = {}) {
  const home = mkdtempSync(join(sandbox, 'home-'));
  const r = spawnSync(process.execPath, ['--import', './test/support/cliFetchFixture.mjs', '--import', 'tsx', 'src/cli.ts', ...args], {
    cwd: resolve('.'), encoding: 'utf8', timeout: 30_000,
    env: { HOME: home, PATH: emptyPath, HATCHABOT_URL: 'http://fixture.invalid', HATCHABOT_TOKEN: 'fixture-cli-value', HATCHABOT_CWD: work, HB_CLI_FIXTURE: JSON.stringify([...base, ...routes]), ...env },
  });
  expect(r.error).toBeUndefined();
  const requests: Seen[] = r.stdout.split('\n').filter((l) => l.startsWith('FIXTURE_REQUEST ')).map((l) => JSON.parse(l.slice('FIXTURE_REQUEST '.length)));
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, requests };
}

const agents = [
  { id: 'a1', name: 'Homework Helper', slug: 'homework-helper', state: 'RUNNING', webOnly: true, role: 'owner', aiProfileId: 'p1' },
  { id: 'a2', name: 'Soccer Schedule', slug: 'soccer-schedule', state: 'RUNNING', botUsername: 'soccerfixturebot', role: 'owner', aiProfileId: 'p1' },
  { id: 'a3', name: 'Garden Notes', slug: 'garden-notes', state: 'RUNNING', botUsername: 'gardenfixturebot', role: 'member', aiProfileId: 'p1' },
  { id: 'a4', name: 'Recipe Box', slug: 'recipe-box', state: 'RUNNING', otherChannels: [{ kind: 'discord' }], role: 'owner', aiProfileId: 'p1' },
];
const profiles = [
  { id: 'p1', name: 'First source', mine: true, kind: 'api_key' },
  { id: 'p2', name: 'Default source', mine: true, kind: 'api_key', defaultSource: true },
];

it.each([
  ['telegram', 'telegram', '@currentbot detached. Its token could not be saved in its pool.'],
  ['discord', 'channels/discord', 'could not be saved as a spare'],
  ['slack', 'channels/slack', 'could not be saved as a spare'],
])('%s remove reports a failed save from the detach answer', (kind, path, warning) => {
  const result = cli([{ path: '/v1/agents', reply: agents },
    { path: '/v1/agents/a2/' + path, method: 'DELETE', status: 202, reply: { released: 'currentbot', parked: false } }],
  [kind, 'remove', 'a2', '--yes']);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain(warning);
});

it('env says of a variable that the agent’s own commands do not get it, as it is set and in the list (HB-2202)', () => {
  const note = 'OpenClaw keeps DATABASE_URL from the commands the agent runs.';
  const envVars = [
    { id: 'e1', name: 'GARDEN_KEY', createdAt: '2026-12-01T08:00:00.000Z' },
    { id: 'e2', name: 'DATABASE_URL', createdAt: '2026-12-02T08:00:00.000Z', note },
  ];
  const routes = [{ path: '/v1/agents', reply: agents }, { path: '/v1/agents/a1', reply: { ...agents[0], envVars } },
    { path: '/v1/agents/a1/env', method: 'POST', reply: { ...agents[0], envVars } }];
  const said = (args: string[]) => {
    const r = cli(routes, ['env', 'a1', ...args]);
    expect(r.status, r.stderr).toBe(0);
    return r.stdout.split('\n').filter((l) => l && !l.startsWith('FIXTURE_REQUEST '));
  };
  expect(said(['set', 'DATABASE_URL', 'made-up'])).toEqual(['DATABASE_URL set — applies on the next rebuild', note]);
  expect(said(['set', 'GARDEN_KEY', 'made-up'])).toEqual(['GARDEN_KEY set — applies on the next rebuild']);
  expect(said([]).map((l) => l.replace(/ {2,}/, ' '))).toEqual(['GARDEN_KEY set 2026-12-01', 'DATABASE_URL set 2026-12-02', ` ${note}`]);
});

it('prints the new agent ID before its first provisioning check when requested', () => {
  const r = cli([
    { path: '/v1/ai-profiles', reply: profiles },
    { path: '/v1/hosts', reply: [{ id: 'local', kind: 'local' }] },
    { path: '/v1/agents', method: 'POST', reply: { id: 'fixture-id' } },
    { path: '/v1/agents/fixture-id', reply: { state: 'FAILED', stateReason: 'fixture failure' } },
  ], ['create', 'Garden Notes', '--no-telegram', '--print-id']);
  expect(r.stderr).toContain('fixture failure');
  expect(r.status).toBe(1);
  expect(r.stdout).toMatch(/created-id fixture-id\ncreating "Garden Notes"…\nFIXTURE_REQUEST .*"path":"\/v1\/agents\/fixture-id"/);
});

it('list tells an agent that runs from one that does not answer (HB-2147), or cannot: its machine does not (HB-2148)', () => {
  const since = '2026-12-27T14:10:00.000Z';
  const reply = agents.map((a) => (a.id === 'a2' ? { ...a, notAnsweringSince: since } : a.id === 'a3' ? { ...a, hostUnreachable: true, dockerDown: true } : a));
  const text = cli([{ path: '/v1/agents', reply }], ['list']).stdout;
  expect(text).toMatch(/^Homework Helper +RUNNING /m);
  expect(text).toMatch(/^Soccer Schedule +NO ANSWER /m);
  expect(text).toMatch(/^Garden Notes +OUT OF REACH /m);
  const json = cli([{ path: '/v1/agents', reply }], ['list', '--json']).stdout.replace(/^FIXTURE_REQUEST .*\n/gm, '');
  expect((JSON.parse(json) as Array<{ id: string; state: string; notAnsweringSince: string | null; outOfReach: boolean }>).slice(0, 3).map((a) => [a.id, a.state, a.notAnsweringSince, a.outOfReach]))
    .toEqual([['a1', 'RUNNING', null, false], ['a2', 'RUNNING', since, false], ['a3', 'RUNNING', null, true]]);
});

it('health exits 1 for an agent that does not answer, so a script can ask (HB-2149)', () => {
  const health = (status: string) => cli([{ path: '/v1/agents', reply: agents }, { path: '/v1/agents/a1/health', reply: { status, reachable: status !== 'unreachable' } }], ['health', 'a1']);
  const silent = health('unreachable');
  expect(silent.stdout).toContain('Homework Helper: not answering');
  expect(silent.status).toBe(1);
  // One that answers with something wrong beside it (a chat app gone) does answer.
  for (const status of ['healthy', 'degraded']) expect(health(status).status, status).toBe(0);
});

it('ai takes a source by its name, as create and switch-source do; a name nobody has changes nothing (HB-2149)', () => {
  const ai = (source: string) => cli([{ path: '/v1/agents', reply: agents }, { path: '/v1/ai-profiles', reply: profiles }, { path: '/v1/agents/a1', method: 'PATCH', reply: {} }], ['ai', 'a1', source]);
  const named = ai('default SOURCE');
  expect(named.status, named.stderr).toBe(0);
  expect(named.requests.at(-1)).toMatchObject({ method: 'PATCH', path: '/v1/agents/a1', body: { aiProfileId: 'p2' } });
  // The command it offers next is one that can be typed as it stands.
  expect(named.stdout).toContain('hatchabot ai "Homework Helper" p2 --now');
  const nobody = ai('Third source');
  expect(nobody.status).toBe(1);
  expect(nobody.stderr).toContain('no AI source "Third source"');
  expect(nobody.requests.some((r) => r.method === 'PATCH')).toBe(false);
});

it.each([['retry', 'provision', 'FAILED'], ['unarchive', 'restore', 'ARCHIVED']])('%s --wait waits, and says how it ended (HB-2149)', (cmd, route, state) => {
  const now = (seen: Record<string, unknown>) => ({ reply: { ...agents[0], ...seen } });
  const waited = (...looks: Array<{ reply: unknown }>) => cli([
    { path: '/v1/agents', reply: [{ ...agents[0], state }] },
    { path: `/v1/agents/a1/${route}`, method: 'POST', status: 202, reply: {} },
    { path: '/v1/agents/a1', replies: looks },
  ], [cmd, 'a1', '--yes', '--wait'], { HB_CLI_FIXTURE_CLOCK: 'virtual' });
  const settingUp = now({ state: 'PROVISIONING', busy: true });

  // Failed and busy: its turn has not come, and the failure is the last try's.
  const up = waited(now({ state: 'FAILED', stateReason: 'the last try', busy: true }), settingUp, now({ state: 'RUNNING', busy: false }));
  expect(up.status, up.stderr).toBe(0);
  expect(up.stdout).toContain('"Homework Helper" is RUNNING.');
  const failed = waited(settingUp, now({ state: 'FAILED', stateReason: 'a made-up reason' }));
  expect([failed.status, failed.stderr]).toEqual([1, expect.stringContaining('"Homework Helper" failed: a made-up reason')]);
  // One that waits for a bot token waits for its owner: said at once, not after a quarter of an hour.
  const asks = waited(settingUp, now({ state: 'PROVISIONING', busy: false, pendingAction: { type: 'bot_token' } }));
  expect([asks.status, asks.stderr]).toEqual([1, expect.stringContaining('waiting on you')]);
});

it('data is another word for folders, not for app (HB-2150)', () => {
  const shared = { ...agents[0], dataSources: [{ id: 'ds1', kind: 'folder', access: 'ro', mountName: 'notes', hostPath: '/home/made-up/notes' }] };
  const said = (cmd: string) => cli([{ path: '/v1/agents', reply: [shared] }], [cmd, 'a1']);
  const [data, folders] = [said('data'), said('folders')];
  expect(folders.stdout).toContain('/home/made-up/notes');
  expect([data.status, data.stdout], data.stderr).toEqual([0, folders.stdout]);
});

it('prints a Hatchabot launch link for the console worker check', () => {
  const result = cli([{ path: '/v1/agents', reply: agents }], ['console', 'a1']);
  expect(result.status).toBe(0);
  expect(result.stdout.split('\n')).toContain('http://fixture.invalid/#console=a1');
});

describe('app inspect, install and create keep a git address as typed (audit #057)', () => {
  it('helper: addresses pass through; folders resolve from where the command was typed', () => {
    for (const url of ['https://example.org/fixture/app.git', 'ssh://git@example.org/fixture/app.git', 'git@example.org:fixture/app.git']) {
      expect(appSourceArg(url, '/srv/work', '/home/someone')).toBe(url);
    }
    expect(appSourceArg('apps/meal-plan', '/srv/work', '/home/someone')).toBe('/srv/work/apps/meal-plan');
    expect(appSourceArg('~/meal-plan', '/srv/work', '/home/someone')).toBe('/home/someone/meal-plan');
    expect(appSourceArg('/opt/meal-plan', '/srv/work', '/home/someone')).toBe('/opt/meal-plan');
  });

  it('the real commands send the address the server can clone', () => {
    const stop = { status: 400, reply: { error: 'fixture: stops here' } };
    for (const repo of ['https://example.org/fixture/app.git', 'git@example.org:fixture/app.git']) {
      for (const args of [['app', 'inspect', repo], ['app', 'install', 'Homework Helper', repo], ['app', 'create', 'Fixture App', repo]]) {
        const r = cli([{ path: '/v1/agents', method: 'GET', reply: agents }, { path: '/v1/apps/inspect', ...stop }, { path: '/v1/agents/a1/app', ...stop }], args);
        const sent = r.requests.find((x) => x.path === '/v1/apps/inspect' || x.path === '/v1/agents/a1/app');
        expect(sent?.body.source, args.join(' ')).toBe(repo);
      }
    }
    // A folder is still a folder, from the command's own directory.
    const r = cli([{ path: '/v1/apps/inspect', status: 400, reply: { error: 'fixture: stops here' } }], ['app', 'inspect', 'meal-plan']);
    expect(r.requests.find((x) => x.path === '/v1/apps/inspect')?.body.source).toBe(join(work, 'meal-plan'));
  }, 120_000);
});

it.each([
  ['--ref main', ['--ref', 'main'], 'main'],
  ['no --ref (HEAD)', [], undefined],
])('app create installs the commit its inspection read, with the ref it was given for later updates: %s (HB-1939)', (_case, refArgs, ref) => {
  const read = 'c0ffee0123456789c0ffee0123456789c0ffee01';
  const manifest = { app: 'garden-log', name: 'Garden log', chat: 'Release A: log the garden each evening.', tasks: [] };
  const r = cli([
    { path: '/v1/apps/inspect', reply: { sha: read, manifest, ask: [], connections: [], chat: manifest.chat } },
    { path: '/v1/ai-profiles', reply: profiles },
    { path: '/v1/hosts', reply: [{ id: 'local', kind: 'local' }] },
    { path: '/v1/agents', method: 'POST', reply: { id: 'fixture-id' } },
    { path: '/v1/agents/fixture-id', reply: { id: 'fixture-id', state: 'RUNNING' } },
    { path: '/v1/agents/fixture-id/app', method: 'POST', reply: { app: { app: 'garden-log', name: 'Garden log', sha: read, source: 'x', ref: ref ?? 'HEAD', tasks: [] } } },
  ], ['app', 'create', 'Garden Notes', 'https://example.org/fixture/garden-log.git', ...refArgs, '--no-telegram']);
  expect(r.status, r.stderr).toBe(0);
  expect(r.requests.find((x) => x.path === '/v1/apps/inspect')?.body.ref).toBe(ref);
  const made = r.requests.find((x) => x.method === 'POST' && x.path === '/v1/agents');
  expect(made?.body.persona).toBe(manifest.chat);
  const install = r.requests.find((x) => x.method === 'POST' && x.path === '/v1/agents/fixture-id/app');
  expect(install?.body).toEqual({ source: 'https://example.org/fixture/garden-log.git', ...(ref ? { ref } : {}), commit: read, values: {}, fromCreation: true });
}, 60_000);

it('app create, with its agent waiting for something: the install it says to run is the one asked for, its ref and settings too, a setting by its name (HB-1939)', () => {
  const manifest = { app: 'garden-log', name: 'Garden log', chat: 'Release A: log the garden each evening.', tasks: [], config: { key: { label: 'Key', required: true }, bed: { label: 'Bed' } } };
  const create = (...more: string[]) => cli([
    { path: '/v1/apps/inspect', reply: { sha: 'c0ffee0123456789c0ffee0123456789c0ffee01', manifest, ask: [], connections: [], chat: manifest.chat } },
    { path: '/v1/ai-profiles', reply: profiles },
    { path: '/v1/hosts', reply: [{ id: 'local', kind: 'local' }] },
    { path: '/v1/agents', method: 'POST', reply: { id: 'fixture-id' } },
    { path: '/v1/agents/fixture-id', reply: { id: 'fixture-id', state: 'FAILED' } },
  ], ['app', 'create', 'Garden Notes', 'https://example.org/fixture/garden-log.git', '--no-telegram', 'key=made-up-value', ...more]);
  const pinned = create('--ref', 'v2', 'bed=north');
  expect(pinned.status).toBe(1);
  expect(pinned.stderr).toContain('install with: hatchabot app install "Garden Notes" https://example.org/fixture/garden-log.git --ref v2 key=… bed=… (each … the value you gave)');
  expect(pinned.stderr).not.toContain('made-up-value');
  expect(create().stderr).toContain('garden-log.git key=… (each');
}, 60_000);

describe('a bare `hatchabot pairing` asks only agents on a chat app (audit #058)', () => {
  it('helper: running agents of yours with a bot or another chat app', () => {
    expect(pairingTargets(agents).map((a) => a.id)).toEqual(['a2', 'a4']);
  });

  it('a web-only agent first in the list no longer stops the scan; one that lost its chat app is passed over', () => {
    const r = cli([
      { path: '/v1/agents', reply: agents },
      { path: '/v1/agents/a1/pairing', status: 404, reply: { error: 'Not found' } },
      { path: '/v1/agents/a2/pairing', status: 404, reply: { error: 'Not found' } },
      { path: '/v1/agents/a4/pairing', reply: [{ code: 'FIXTURE1', meta: { firstName: 'Visitor' } }] },
    ], ['pairing']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.requests.some((x) => x.path === '/v1/agents/a1/pairing')).toBe(false);
    expect(r.requests.some((x) => x.path === '/v1/agents/a3/pairing')).toBe(false);
    expect(r.stdout).toContain('Recipe Box: Visitor wants to talk');
  }, 60_000);
});

describe('switch-source refuses an --agents list that names nobody (audit #059)', () => {
  it('helper: given and empty is a problem; not given is all', () => {
    expect(agentsFilter(new Map())).toEqual({});
    expect(agentsFilter(new Map([['agents', '']])).problem).toMatch(/names no agent/);
    expect(agentsFilter(new Map([['agents', ' , ']])).problem).toMatch(/names no agent/);
    expect(agentsFilter(new Map([['agents', 'a1, ,a2']])).names).toEqual(['a1', 'a2']);
  });

  it('the real command stops before switching anything', () => {
    for (const list of ['', ' , ']) {
      const r = cli([{ path: '/v1/ai-profiles', reply: profiles }, { path: '/v1/agents', reply: agents }, { path: '/v1/ai-profiles/p2/adopt-agents', reply: { switched: 2 } }], ['switch-source', '--to', 'p2', '--agents', list]);
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/--agents names no agent/);
      expect(r.requests.some((x) => x.path === '/v1/ai-profiles/p2/adopt-agents')).toBe(false);
    }
    // Left out: every agent of yours, as before (the server reads no list as all).
    const all = cli([{ path: '/v1/ai-profiles', reply: profiles }, { path: '/v1/ai-profiles/p2/adopt-agents', reply: { switched: 2 } }], ['switch-source', '--to', 'p2']);
    expect(all.status, all.stderr).toBe(0);
    expect(all.requests.find((x) => x.path === '/v1/ai-profiles/p2/adopt-agents')?.body.apply).toBeUndefined();
  }, 60_000);
});

describe('switch-source reads --to and --agents the way every other command does (HB-0354, HB-0355)', () => {
  const shared = [
    { id: 'p-theirs', name: 'Shared', mine: false, kind: 'api_key' },
    { id: 'p-mine', name: 'shared', mine: true, kind: 'api_key' },
  ];
  const adopt = (id: string): Route => ({ path: `/v1/ai-profiles/${id}/adopt-agents`, reply: { switched: 1 } });

  it('a name two sources share is refused with their ids, and nothing moves', () => {
    const r = cli([{ path: '/v1/ai-profiles', reply: shared }, adopt('p-theirs'), adopt('p-mine')], ['switch-source', '--to', 'shared']);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/names 2 AI sources — use its id: p-theirs, p-mine/);
    expect(r.requests.some((x) => x.path.endsWith('/adopt-agents'))).toBe(false);
    // Its id picks it.
    const ok = cli([{ path: '/v1/ai-profiles', reply: shared }, adopt('p-mine')], ['switch-source', '--to', 'p-mine']);
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.requests.some((x) => x.path === '/v1/ai-profiles/p-mine/adopt-agents')).toBe(true);
    // An empty --to is a usage error, never the default source.
    const empty = cli([{ path: '/v1/ai-profiles', reply: profiles }, adopt('p2')], ['switch-source', '--to', ' ']);
    expect(empty.status).toBe(1);
    expect(empty.requests.some((x) => x.path.endsWith('/adopt-agents'))).toBe(false);
  }, 60_000);

  it('a whole id in --agents is its own agent, even with another named after it listed first', () => {
    const list = [
      { id: 'agent-y', name: 'agent-x', slug: 'agent-x', state: 'RUNNING', role: 'owner', aiProfileId: 'p1' },
      { id: 'agent-x', name: 'Kitchen', slug: 'kitchen', state: 'RUNNING', role: 'owner', aiProfileId: 'p1' },
    ];
    const r = cli([{ path: '/v1/ai-profiles', reply: profiles }, { path: '/v1/agents', reply: list }, adopt('p2')], ['switch-source', '--to', 'p2', '--agents', 'agent-x']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.requests.find((x) => x.path === '/v1/ai-profiles/p2/adopt-agents')?.body.apply).toEqual(['agent-x']);
  }, 60_000);

  it('a name two agents share, or one nobody has, stops the whole switch', () => {
    const twins = [...agents, { id: 'a5', name: 'homework helper', slug: 'homework-helper-2', state: 'RUNNING', role: 'owner', aiProfileId: 'p1' }];
    for (const [names, why] of [['HOMEWORK HELPER,Recipe Box', /names 2 agents/], ['Recipe Box,Nobody Here', /no agent matches "Nobody Here"/]] as const) {
      const r = cli([{ path: '/v1/ai-profiles', reply: profiles }, { path: '/v1/agents', reply: twins }, adopt('p2')], ['switch-source', '--to', 'p2', '--agents', names]);
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(why);
      expect(r.stderr).toMatch(/nothing was switched/);
      expect(r.requests.some((x) => x.path.endsWith('/adopt-agents'))).toBe(false);
    }
  }, 60_000);
});

describe('adopt puts the new agent on the default AI source (audit #060)', () => {
  it('the ⭐ default, wherever it sits in the list; --profile still wins', () => {
    expect(pickProfile(profiles).hit?.id).toBe('p2');
    const routes: Route[] = [
      { path: '/v1/workspaces/inspect', reply: { path: '/srv/fixture-workspace', markdownFiles: [], files: [], bytes: 0 } },
      { path: '/v1/ai-profiles', reply: profiles },
      { path: '/v1/hosts', reply: [{ id: 'h1', kind: 'local' }] },
      { path: '/v1/agents', method: 'POST', reply: { id: 'new-agent' } },
      { path: '/v1/agents/new-agent', reply: { id: 'new-agent', name: 'Fixture Agent', state: 'RUNNING' } },
      { path: '/v1/agents/new-agent/adopt-workspace', reply: { files: 0, bytes: 0 } },
    ];
    const r = cli(routes, ['adopt', '/srv/fixture-workspace', 'Fixture Agent', '--no-telegram']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.requests.find((x) => x.path === '/v1/agents' && x.method === 'POST')?.body.aiProfileId).toBe('p2');
    const named = cli(routes, ['adopt', '/srv/fixture-workspace', 'Fixture Agent', '--no-telegram', '--profile', 'First source']);
    expect(named.requests.find((x) => x.path === '/v1/agents' && x.method === 'POST')?.body.aiProfileId).toBe('p1');
  }, 60_000);
});

it('reach shows the closed listener and the cleanup advice after an interrupted switch', () => {
  const path = '/v1/public-access';
  const warning = 'Public cleanup is incomplete. Verify public settings (EIO). Run hatchabot reach off.';
  const status = cli([{ path, reply: { on: true, serving: false, listening: false, recovered: { warning } } }], ['reach', 'status']);
  expect(status.status).toBe(0);
  expect(status.stdout).toContain('The public listener is closed.');
  expect(status.stdout).toContain(warning);
  const on = cli([
    { path, reply: { on: false } },
    { path: path + '/on', method: 'POST', status: 409, reply: { error: 'Save public settings (EIO)', warning } },
  ], ['reach', 'on', '--yes']);
  expect(on.status).toBe(1);
  expect(on.stderr).toContain(warning);
});

it('reach on prints why Tailscale refused, and what to run (HB-2108)', () => {
  const path = '/v1/public-access';
  const missing = [{ what: 'Tailscale takes no change from the user Hatchabot runs as (access denied).', fix: 'Run `sudo tailscale set --operator=$USER` as that user, once, then turn public access on again.' }];
  const on = cli([
    { path, reply: { on: false } },
    { path: path + '/on', method: 'POST', status: 409, reply: { error: 'Turn on Funnel (EIO)', missing } },
  ], ['reach', 'on', '--yes']);
  expect(on.status).toBe(1);
  expect(on.stderr).toContain(`✗ Tailscale: ${missing[0]!.what} ${missing[0]!.fix}`);
});

describe('a command a script does refuses an option it does not have (HB-2258)', () => {
  // The script is never reached: the only bash on this PATH says what it was asked to run.
  const shims = mkdtempSync(join(sandbox, 'bash-'));
  writeFileSync(join(shims, 'bash'), '#!/bin/sh\necho "RAN $*"\n', { mode: 0o755 });
  const run = (...args: string[]) => cli([], args, { PATH: pathEntry(shims), HATCHABOT_DEV_DIR: work });

  it.each([
    ['upgrade', '--version', 'v2.31.3'], ['upgrade', '--check'], ['upgrade', 'beta', '--json'], ['versions', '--dry-run'],
    ['deploy', 'v2.31.3', '--dry-run'], ['promote', 'v2.31.3', 'beta', '--json'], ['release', '2.31.3', '--dry-run'], ['channels', '--dry-run'],
  ])('%s %s %s', (...args) => {
    const r = run(...args);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain(`hatchabot ${args[0]} has no option ${args.find((a) => a.startsWith('--'))}: nothing was done`);
    expect(r.status).toBe(1);
  });

  it('goes on with none, with -y, and with the ones release has', () => {
    expect(run('upgrade').stdout).toMatch(/^RAN \S+\/scripts\/upgrade\.sh\n$/);
    expect(run('upgrade', '--dry-run').stdout).toMatch(/^RAN \S+\/scripts\/upgrade\.sh --dry-run\n$/);
    expect(run('upgrade', '--dry-run', 'beta').stdout).toMatch(/^RAN \S+\/scripts\/upgrade\.sh beta --dry-run\n$/);
    expect(run('upgrade', 'beta', '-y').stdout).toMatch(/^RAN \S+\/scripts\/upgrade\.sh beta\n$/);
    expect(run('release', '2.31.3', '--publisher-copy-matches').stdout).toMatch(/^RAN \S+\/scripts\/release\.sh 2\.31\.3 --publisher-copy-matches\n$/);
  });
});

describe('promote runs the shared house command in the development checkout (HB-2249)', () => {
  // The only house on this PATH says what it was asked, a word to a line, and where.
  const shims = mkdtempSync(join(sandbox, 'house-'));
  writeFileSync(join(shims, 'house'), '#!/bin/sh\nfor word in "$@"; do echo "[$word]"; done\necho "in $(pwd -P)"\nexit "${HB_HOUSE_EXIT:-0}"\n', { mode: 0o755 });
  const run = (args: string[], env: Record<string, string> = {}) => cli([], ['promote', ...args], { PATH: pathEntry(shims), HATCHABOT_DEV_DIR: work, ...env });

  it.each<[string, string[], string[]]>([
    ['to stable when no channel is named', ['v2.31.3'], ['promote', 'stable', 'v2.31.3']],
    ['to beta', ['v2.31.3', 'beta'], ['promote', 'beta', 'v2.31.3']],
    ['--dry-run', ['v2.31.3', 'beta', '--dry-run'], ['promote', 'beta', 'v2.31.3', '--dry-run']],
    ['--back with its reason, spaces and all', ['v2.31.2', '--back', '--reason', "v2.31.3  loses 'some' replies"],
      ['promote', 'stable', 'v2.31.2', '--back', '--trailer', "Rollback-Reason: v2.31.3 loses 'some' replies"]],
    ['the channel first, as house has it', ['beta', 'v2.31.3'], ['promote', 'beta', 'v2.31.3']],
    ['--back alone, which the hook refuses', ['v2.31.2', '--back', '--dry-run'], ['promote', 'stable', 'v2.31.2', '--back', '--dry-run']],
  ])('%s', (_case, args, asked) => {
    const r = run(args);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe([...asked.map((word) => `[${word}]`), `in ${realpathSync(work)}`, ''].join('\n'));
  });

  it('ends as house does: refused, failed or still waiting', () => {
    for (const code of [1, 2, 3]) expect(run(['v2.31.3'], { HB_HOUSE_EXIT: String(code) }).status).toBe(code);
  });

  it('a reason without --back is refused, and nothing is run', () => {
    const r = run(['v2.31.2', '--reason', 'v2.31.3 loses replies']);
    expect([r.status, r.stdout]).toEqual([1, '']);
    expect(r.stderr).toContain('--reason says why a channel goes back: it goes with --back. Nothing was done.');
  });

  it('with no house on the PATH it says so, and where to read on', () => {
    const r = run(['v2.31.3'], { PATH: emptyPath });
    expect([r.status, r.stdout]).toEqual([1, '']);
    expect(r.stderr).toContain('could not run the house command, which moves a channel (docs/releasing.md, "Channels")');
  });
});

it.each([
  [['v2.31.3', 'beta', 'v2.31.2'], 'takes a release and stable or beta, not "v2.31.3 beta v2.31.2"'], [['stable', 'beta', 'v2.31.3'], 'takes a release and stable or beta, not "stable beta v2.31.3"'],
  [['v2.31.2', '--back', '--reason', '  '], '--reason needs words'], [['v2.31.3', '--dry-run'], 'which is not there: it is the development checkout'],
])('hatchabot promote %j is refused in its own words, and runs nothing', (args, words) => {
  const shims = mkdtempSync(join(sandbox, 'no-house-'));
  writeFileSync(join(shims, 'house'), '#!/bin/sh\necho RAN\n', { mode: 0o755 });
  const r = cli([], ['promote', ...args], { PATH: pathEntry(shims), HATCHABOT_DEV_DIR: words.startsWith('which') ? join(sandbox, 'gone') : work });
  expect([r.status, r.stdout]).toEqual([1, '']);
  expect(r.stderr).toContain(words);
});

describe('the version commands (HB-2257)', () => {
  const version = `v${JSON.parse(readFileSync('package.json', 'utf8')).version}`;

  it.each(['--version', 'version'])('%s says the release that is running, and asks nobody', (arg) => {
    const r = cli([], [arg]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^hatchabot v\d+\.\d+\.\d+( \(at commit [0-9a-f]+, which is no release\))?\n$/);
    expect(r.stdout).toContain(version);
  });

  it('versions says the one release installed here, and --json the same for a program', () => {
    const said = cli([], ['versions']), json = cli([], ['versions', '--json']);
    expect(said.stdout).toContain(version);
    expect(said.stdout).toContain(resolve('.'));
    expect(JSON.parse(json.stdout).installed).toMatchObject([{ version: version.slice(1), path: resolve('.'), default: true, running: true }]);
  });

  it('channels takes "all" or nothing', () => {
    const r = cli([], ['channels', 'beta']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('hatchabot channels takes "all" or nothing, not "beta"');
  });

  it('--version after a command still takes a value', () => {
    expect(cli([], ['upgrade-image', '--version']).stderr).toContain('--version needs a value');
  });
});

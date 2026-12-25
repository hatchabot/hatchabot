import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { box } from './helpers/routesBox.js';
import { describe, expect, it } from 'vitest';
import { runFolders, fmtHealth, fmtUsage, fmtFleetUsage, foldersAskedLines, type FoldersIo } from '../src/cli.js';

/**
 * The `folders` command's real logic — especially the rm branch that must route
 * a legacy shared-path removal to a PATCH but a data-source removal to a DELETE.
 * A regression here fails silently (prints "removed", removes nothing).
 */

function harness(agent: any) {
  const calls: Array<[string, string, unknown?, string?]> = [];
  const logs: string[] = [];
  const gitReply = { dataSources: [{ kind: 'git', mountName: 'defs', pubKey: 'ssh-ed25519 AAAAKEY' }] };
  const io: FoldersIo = {
    resolveAgent: async () => agent,
    jsonPost: async (path, body, method) => {
      calls.push(['post', path, body, method]);
      return { json: async () => gitReply };
    },
    apiDelete: async (path) => { calls.push(['delete', path]); },
    log: (m) => { logs.push(m); },
    fail: (m) => { throw new Error(m); },
    resolvePath: (raw) => raw, // identity in tests
  };
  const flags = (...on: string[]) => ({ has: (k: string) => on.includes(k) });
  return { io, calls, logs, flags };
}

const AGENT = {
  id: 'a1', name: 'Kitchen',
  sharedPaths: ['/home/me/docs', '/home/me/other'],
  dataSources: [
    { id: 'ds1', kind: 'folder', access: 'ro', mountName: 'notes', hostPath: '/home/me/notes', legacy: false },
    { id: 'ds2', kind: 'git', access: 'rw', mountName: 'defs', repoUrl: 'git@github.com:o/defs.git', legacy: false },
    { id: 'legacy:/home/me/docs', kind: 'folder', access: 'ro', mountName: 'docs', hostPath: '/home/me/docs', legacy: true },
  ],
};

describe('runFolders', () => {
  it('lists all data sources, tagging legacy ones', async () => {
    const { io, logs, flags } = harness(AGENT);
    await runFolders(io, ['Kitchen'], flags());
    expect(logs).toEqual([
      '"Kitchen" data sources:',
      '  ro folder   notes            /home/me/notes',
      '  rw git      defs             git@github.com:o/defs.git',
      '  ro folder   docs             /home/me/docs   (legacy)',
    ]);
  });

  it('lists a member’s mounts when their locations are private', async () => {
    const { io, logs, flags } = harness({ name: AGENT.name, role: 'user', dataSources: [
      { kind: 'git', access: 'rw', mountName: 'defs' },
      { kind: 'folder', access: 'ro', mountName: 'notes', legacy: true },
    ] });
    await runFolders(io, [AGENT.name], flags());
    expect(logs).toEqual(['"Kitchen" data sources:', '  rw git      defs', '  ro folder   notes   (legacy)']);
  });

  it('lists a host-path folder by its basename in both shared replies and the CLI', async () => {
    const b = await box();
    b.agent('garden', { state: 'STOPPED' });
    b.store.insertMembership({ id: 'seat', agentId: 'garden', userId: 'reader', role: 'user', status: 'active' });
    const dir = mkdtempSync(join(tmpdir(), 'private-project-'));
    const path = join(dir, 'notes');
    try {
      mkdirSync(path);
      const added = await b.f.inject({ method: 'POST', url: '/v1/agents/garden/data-sources', headers: { 'x-hatchabot-owner': 'o' },
        payload: { kind: 'folder', access: 'ro', atHostPath: true, path } });
      expect(added.statusCode, added.body).toBe(200);
      const [source] = added.json().dataSources;
      expect(source).toMatchObject({ hostPath: path, mountAtHostPath: true, mountName: expect.stringContaining('private-project') });
      for (const url of ['/v1/agents', '/v1/agents/garden']) {
        const res = await b.f.inject({ url, headers: { 'x-hatchabot-owner': 'reader' } });
        expect(res.statusCode).toBe(200);
        const agent = url === '/v1/agents' ? res.json()[0] : res.json();
        expect(agent.dataSources).toEqual([{ id: source.id, kind: 'folder', access: 'ro', mountName: 'notes', legacy: false }]);
        expect(res.body).not.toContain('private-project');
        const { io, logs, flags } = harness(agent);
        await runFolders(io, ['garden'], flags());
        expect(logs).toEqual(['"garden" data sources:', '  ro folder   notes']);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); await b.f.close(); }
  });

  it('reports an empty fleet cleanly', async () => {
    const { io, logs, flags } = harness({ id: 'a1', name: 'Bare', dataSources: [] });
    await runFolders(io, ['Bare'], flags());
    expect(logs.join('\n')).toMatch(/no data sources/);
  });

  it('add posts a folder data source with the chosen access', async () => {
    const { io, calls, flags } = harness(AGENT);
    await runFolders(io, ['Kitchen', 'add', '/home/me/x'], flags('rw'));
    expect(calls).toContainEqual(['post', '/v1/agents/a1/data-sources', { kind: 'folder', access: 'rw', path: '/home/me/x' }, undefined]);
  });

  it('add-repo posts a git source and prints the deploy key', async () => {
    const { io, calls, logs, flags } = harness(AGENT);
    await runFolders(io, ['Kitchen', 'add-repo', 'git@github.com:o/r.git'], flags());
    expect(calls).toContainEqual(['post', '/v1/agents/a1/data-sources', { kind: 'git', access: 'ro', repoUrl: 'git@github.com:o/r.git' }, undefined]);
    expect(logs.join('\n')).toMatch(/ssh-ed25519 AAAAKEY/);
  });

  it('add-repo --public posts public:true and prints no key; --public with --rw is refused', async () => {
    const { io, calls, logs, flags } = harness(AGENT);
    await runFolders(io, ['Kitchen', 'add-repo', 'https://github.com/hatchabot/hatchabot'], flags('public'));
    expect(calls).toContainEqual(['post', '/v1/agents/a1/data-sources', { kind: 'git', access: 'ro', repoUrl: 'https://github.com/hatchabot/hatchabot', public: true }, undefined]);
    expect(logs.join('\n')).toMatch(/No deploy key needed/);
    await expect(runFolders(io, ['Kitchen', 'add-repo', 'https://github.com/o/r'], flags('public', 'rw'))).rejects.toThrow(/read-only/);
  });

  it('rm of a DATA SOURCE issues a DELETE by id', async () => {
    const { io, calls, flags } = harness(AGENT);
    await runFolders(io, ['Kitchen', 'rm', 'notes'], flags());
    expect(calls).toContainEqual(['delete', '/v1/agents/a1/data-sources/ds1']);
  });

  it('rm of a LEGACY folder asks to remove just that path, never sending the folders that stay (HB-0044)', async () => {
    const { io, calls, flags } = harness(AGENT);
    await runFolders(io, ['Kitchen', 'rm', 'docs'], flags());
    expect(calls).toContainEqual(['post', '/v1/agents/a1', { removeSharedPath: '/home/me/docs' }, 'PATCH']);
    // The whole list sent back had the folder that stays checked again: one that no longer passed stopped this removal.
    expect(calls.some((c) => c[0] === 'post' && 'sharedPaths' in Object(c[2]))).toBe(false);
  });

  it('rm of an unknown name fails rather than silently no-op', async () => {
    const { io, flags } = harness(AGENT);
    await expect(runFolders(io, ['Kitchen', 'rm', 'nope'], flags())).rejects.toThrow(/no data source named/);
  });

  it('--none clears the legacy folder list', async () => {
    const { io, calls, flags } = harness(AGENT);
    await runFolders(io, ['Kitchen'], flags('none'));
    expect(calls).toContainEqual(['post', '/v1/agents/a1', { sharedPaths: [] }, 'PATCH']);
  });

  it('rejects an unknown subcommand', async () => {
    const { io, flags } = harness(AGENT);
    await expect(runFolders(io, ['Kitchen', 'wat'], flags())).rejects.toThrow(/unknown subcommand/);
  });
});

describe('fmtHealth / fmtUsage (CLI parity output)', () => {
  it('summarizes a healthy probe with its Telegram state', () => {
    const out = fmtHealth('Kitchen', { status: 'healthy', reachable: true, telegram: { connected: true, lastError: null } });
    expect(out).toMatch(/Kitchen: responding/);
    expect(out).toMatch(/telegram: connected/);
  });

  it('surfaces a degraded probe with the last error and reasons', () => {
    const out = fmtHealth('Kitchen', {
      status: 'degraded', reachable: true,
      telegram: { connected: false, lastError: 'auth failed' },
      eventLoop: { degraded: true, reasons: ['lag'] },
      pluginErrors: ['telegram: boom'],
    });
    expect(out).toMatch(/degraded/);
    expect(out).toMatch(/disconnected \(auth failed\)/);
    expect(out).toMatch(/event loop: degraded — lag/);
    expect(out).toMatch(/plugin errors: telegram: boom/);
  });

  it('says which chat app is not connected when Discord or Slack degrades it (regression audit, 2026-10-22)', () => {
    const out = fmtHealth('Garden', { status: 'degraded', reachable: true, disconnected: ['discord', 'slack'] });
    expect(out).toMatch(/Garden: degraded/);
    expect(out).toMatch(/discord: disconnected/);
    expect(out).toMatch(/slack: disconnected/);
  });

  // The gateway answering is not its AI source answering (2026-09-30).
  it('says when its AI source last answered, or since when it has refused', () => {
    const ok = fmtHealth('Kitchen', { status: 'healthy', reachable: true, aiSource: { name: 'Max', lastAnsweredAt: '2026-09-30T10:00:00.000Z' } });
    expect(ok).toMatch(/AI source: last answered 2026-09-30T10:00:00.000Z \(Max\)/);
    const refused = fmtHealth('Kitchen', { status: 'healthy', reachable: true, aiSource: { lastAnsweredAt: '2026-09-30T10:00:00.000Z', refusingSince: '2026-09-30T11:00:00.000Z', refusal: 'refused' } });
    expect(refused).toMatch(/AI source: refused \(rate-limited\) since 2026-09-30T11:00:00.000Z; last answered 2026-09-30T10:00:00.000Z/);
    expect(fmtHealth('Kitchen', { status: 'healthy', reachable: true, aiSource: {} })).toMatch(/AI source: no answer seen yet/);
  });

  it('renders usage by model, and an empty state', () => {
    const out = fmtUsage('Kitchen', { totalTokens: 1_500_000, sessions: 3, byModel: [{ model: 'claude-opus-4-8', tokens: 1_500_000 }] });
    expect(out).toMatch(/1\.5M tokens · 3 sessions/);
    expect(out).toMatch(/claude-opus-4-8\s+1\.5M/);
    expect(fmtUsage('Bare', { sessions: 0, byModel: [] })).toMatch(/no sessions yet/);
  });

  it('renders the fleet rollup ranked, with cost cells, a total and a live-only note', () => {
    const out = fmtFleetUsage({
      agents: [
        { name: 'Den', totalTokens: 9000, sessions: 1, billing: 'api', cost: { low: 0.045, high: 0.225, partial: false }, byModel: [{ model: 'claude-opus-4-8' }] },
        { name: 'Kitchen', totalTokens: 1750, sessions: 3, billing: 'included', cost: null, byModel: [{ model: 'claude-opus-4-8' }, { model: 'claude-sonnet-5' }] },
      ],
      totalTokens: 10750, totalSessions: 4, counted: 2, skipped: 1,
      cost: { low: 0.045, high: 0.225, partial: false, agents: 1 },
    });
    const lines = out.split('\n');
    expect(lines[0]).toMatch(/Den/); // top consumer first
    expect(lines[0]).toMatch(/\$0.04–\$0.23/); // its cost range
    expect(lines[1]).toMatch(/Kitchen/);
    expect(lines[1]).toMatch(/incl\./); // subscription agent → no per-token cost
    expect(out).toMatch(/claude-opus-4-8 \+1/); // "+N other models" hint
    expect(out).toMatch(/2 running, 1 not counted — live-only/);
    expect(out).toMatch(/est\. API cost across 1 API-keyed agent: \$0.04–\$0.23/);
    // Its low end is every token as fresh input, an estimate, not a bound: cache reads cost less (review of HB-1922).
    expect(out).toContain('a range runs from every token as fresh input (an estimate: cached input costs less) to every token as output;');
    expect(out).not.toContain('brackets');
    expect(fmtFleetUsage({ agents: [], skipped: 2 })).toMatch(/2 stopped — usage is live-only/);
  });

  it('says the fleet rollup is billed by the source each agent runs now, and marks a total that includes an earlier one (HB-1272)', () => {
    const out = fmtFleetUsage({
      agents: [
        { name: 'Den', totalTokens: 9000, sessions: 1, billing: 'api', cost: { low: 0.045, high: 0.225, partial: false }, byModel: [] },
        { name: 'Kitchen', totalTokens: 1750, sessions: 3, billing: 'included', cost: null, earlierSource: true, byModel: [] },
      ],
      totalTokens: 10750, totalSessions: 4, counted: 2, skipped: 0,
      cost: { low: 0.045, high: 0.225, partial: false, agents: 1 },
    });
    const lines = out.split('\n');
    expect(lines[0]).not.toMatch(/\*/);
    expect(lines[1]).toMatch(/incl\.\*/);
    expect(out).toMatch(/est\. API cost across 1 API-keyed agent: \$0.04–\$0.23 — by the source each agent runs now;/);
    expect(out).toMatch(/\* its total includes time on an earlier AI source, billed here as the one it runs now\./);
    // No API-keyed agent: the words all the same; none marked, no footnote.
    const plan = fmtFleetUsage({ agents: [{ name: 'Kitchen', totalTokens: 1750, sessions: 3, billing: 'included', cost: null, byModel: [] }], totalTokens: 1750, totalSessions: 3, counted: 1, skipped: 0, cost: null });
    expect(plan).toMatch(/billed by the source each agent runs now/);
    expect(plan).not.toMatch(/earlier AI source/);
  });
});

describe('restore and import name the folders a full copy asked for (HB-1999)', () => {
  it('each folder with the access asked and the command that adds it read-only, by the agent\'s id; one at its own path is sent to the Data tab', () => {
    expect(foldersAskedLines({ id: 'ag-kitchen-1', name: 'Kitchen' })).toEqual([]);
    expect(foldersAskedLines({ id: 'ag-kitchen-1', name: 'Kitchen', foldersAsked: [
      { path: '/srv/household/recipes', access: 'rw' },
      { path: '/srv/household/menus', access: 'ro', atHostPath: true },
    ] })).toEqual([
      'its copy asked for 2 folders of this machine, given to it only once you add them:',
      '  /srv/household/recipes (it asked for read and write; add --rw to the command to let it write):',
      "    hatchabot folders 'ag-kitchen-1' add '/srv/household/recipes'",
      '  /srv/household/menus (it asked for read-only): at its own path, so add it on its Data tab in the web app',
    ]);
  });

  it('the command is safe to paste whatever the copy named the agent and its folder (review of HB-1999)', () => {
    const hostile = 'Kitchen $(touch pwned) `id` "x\'';
    const path = "/srv/made-up/it's \"odd\" $(touch pwned) `id`\nsecond line";
    const lines = foldersAskedLines({ id: 'ag-kitchen-1', name: hostile, foldersAsked: [{ path, access: 'ro' }] });
    expect(lines.join('\n')).not.toContain('Kitchen');
    // The line saying which folder shows the path with its newline written out, so it is one line.
    expect(lines[1]).toBe('  "/srv/made-up/it\'s \\"odd\\" $(touch pwned) `id`\\nsecond line" (it asked for read-only):');
    const command = lines[2]!.trim();
    expect(command.startsWith('hatchabot ')).toBe(true);
    // Pasted into a shell, it runs hatchabot with exactly these words and nothing else.
    const home = mkdtempSync(join(tmpdir(), 'hb-paste-'));
    try {
      const run = spawnSync('/bin/sh', ['-c', `printf '%s\\0' ${command.slice('hatchabot '.length)}`], { cwd: home, env: { PATH: '/nonexistent', HOME: home }, encoding: 'utf8' });
      expect(run.status).toBe(0);
      expect(run.stdout.split('\0').slice(0, -1)).toEqual(['folders', 'ag-kitchen-1', 'add', path]);
      expect(readdirSync(home)).toEqual([]);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});

import { expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

it('a failed fleet preflight leaves an existing core-live household agent alone', async () => {
  const home = mkdtempSync(join(tmpdir(), 'hb-core-preflight-'));
  vi.stubEnv('HOME', home);
  const household = new Map([['existing', 'core-live notes'], ['other', 'zz google test notes']]);
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    if (init.method === 'DELETE') household.delete(path.split('/').pop()!);
    return new Response(JSON.stringify(path === '/v1/agents' ? [...household].map(([id, name]) => ({ id, name })) : {}), { status: path === '/v1/agents' ? 200 : 403 });
  });
  try {
    // @ts-expect-error plain JS scenario
    const core = await import('../scripts/core-scenarios.mjs');
    // @ts-expect-error plain JS scenario
    const google = await import('../scripts/google-scenarios.mjs');
    await expect(core.run()).rejects.toThrow(/403/);
    await expect(google.run(async () => [{}, {}])).rejects.toThrow(/403/);
    expect(household.get('other')).toBe('zz google test notes');
    expect(household.get('existing')).toBe('core-live notes');
  } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); }
});

it('registers a create receipt before provisioning can fail', async () => {
  const home = mkdtempSync(join(tmpdir(), 'hb-partial-create-'));
  vi.stubEnv('HOME', home);
  const deleted: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    if (init.method === 'DELETE') { deleted.push(path); return Response.json({}); }
    if (path === '/v1/ai-profiles') return Response.json([{ id: 'profile' }]);
    if (path === '/v1/hosts') return Response.json([{ id: 'host', kind: 'local' }]);
    if (init.method === 'POST') return Response.json({ id: 'created' }, {status: 202});
    if (path === '/v1/agents/created') return Response.json({ id: 'created', state: 'FAILED' });
    throw Error(path);
  });
  try {
    // @ts-expect-error plain JS harness
    const { createAgent, cleanupAgents } = await import('../scripts/live-lib.mjs');
    await expect(createAgent('core-live fixture').finally(() => cleanupAgents())).rejects.toThrow(/FAILED/);
    expect(deleted).toEqual(['/v1/agents/created']);
  } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); }
});

it('a clean-up whose connection is lost asks again, and says what lost it when it stays lost (HB-2253)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'hb-cleanup-again-'));
  vi.stubEnv('HOME', home);
  try {
    // @ts-expect-error plain JS harness
    const { cleanupAgents } = await import('../scripts/live-lib.mjs');
    const lost = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_SOCKET' } });
    const pause = vi.fn(async () => {});
    const ids = new Set(['a1']);
    const ask = vi.fn().mockRejectedValueOnce(lost()).mockResolvedValueOnce({ status: 404, json: {} });
    await cleanupAgents(ids, ask, pause);
    expect(ask.mock.calls).toEqual([['/v1/agents/a1', { method: 'DELETE' }], ['/v1/agents/a1', { method: 'DELETE' }]]);
    expect(ids.size).toBe(0);
    const down = vi.fn().mockRejectedValue(lost());
    await expect(cleanupAgents(new Set(['a2']), down, pause)).rejects.toThrow('Could not delete test agents: a2: fetch failed: UND_ERR_SOCKET');
    expect(down).toHaveBeenCalledTimes(5);
  } finally { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); }
});

it.each(['success', 'corrupt', 'partial create', 'partial import', 'legacy', 'wrong length',
  'cancel download', 'cancel import', 'transient read', 'resumed', 'still running', 'unpublished', 'low volume', 'low stage', 'low download', 'disk changed'])('handles a large transfer with %s', async mode => {
  const home = mkdtempSync(join(tmpdir(), 'hb-large-transfer-'));
  vi.stubEnv('HOME', home);
  const signals = new EventEmitter(), deleted: string[] = [], commands: string[] = [];
  const report = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    // @ts-expect-error plain JS scenario
    const { largeRoundTrip, largeSize, withTransferCleanup } = await import('../scripts/transfer-scenarios.mjs');
    // @ts-expect-error plain JS harness
    const { checkTransferSpace } = await import('../scripts/transfer-space.mjs');
    expect(largeSize([])).toBe(200);
    expect(() => largeSize(['--large-mib', '192'])).toThrow();
    const bytes = 240 * 2 ** 20;
    let polls = 0, busy = true, work = '', restarted = false;
    const stalls = mode === 'still running' || mode === 'unpublished';
    let elapsed = 0;
    if (stalls) vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
    const disk = vi.fn((_folder: string, mib: number, copies?: number) => checkTransferSpace(home, mib, copies, undefined, () =>
      ['low volume', 'low stage', 'low download'].map(d => mode === d || (mode === 'disk changed' && commands.includes('dd')) ? 2 ** 30 + bytes : 8 * 2 ** 30)));
    const ops = {
      checkTransferSpace: disk, requireRoom: (n: number) => expect(n).toBe(2), sleep: async () => {
        if (stalls) {
          if (polls >= 2 && busy) throw Error('Polling continued after the deadline');
          elapsed += 20 * 60_000;
        }
      },
      createAgent: (_name: string, _host: unknown, ids: Set<string>) => {
        commands.push('create'); ids.add('source');
        if (mode === 'partial create') throw Error('failed to settle');
        return { id: 'source' };
      },
      inAgent: (a: { id: string }, argv: string[]) => {
        commands.push(argv[0]!);
        if (argv[0] === 'du') return { code: 0, out: '32  /home/node' };
        if (argv[0] === 'dd') { expect(argv).toContain('count=240'); expect(argv).toContain('if=/dev/urandom'); return { code: 0 }; }
        expect(argv[0]).toBe('sha256sum');
        return { code: 0, out: (a.id === 'imported' && mode === 'corrupt' ? 'b' : 'a').repeat(64) + '  payload' };
      },
      download: async (id: string, file: string, signal: AbortSignal) => {
        commands.push('download'); expect(id).toBe('source');
        const header = (mode === 'legacy' ? 'legacy gzip data\n' : 'HATCHABOT/2\n') + JSON.stringify({ bytes, manifest: { state: '' } }) + '\n';
        writeFileSync(file, header); truncateSync(file, bytes + header.length + Number(mode === 'wrong length'));
        if (mode === 'cancel download') {
          const cancelled = new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
          queueMicrotask(() => signals.emit('SIGINT'));
          await cancelled;
        }
        return { code: 0 };
      },
      api: async (path: string, opts?: { method?: string; raw?: Blob }) => {
        if (opts?.method === 'DELETE') {
          const id = path.split('/').pop()!.split('?')[0]!;
          if (id === 'imported' && busy) { busy = false; return { status: 409 }; }
          deleted.push(id); return { status: 200 };
        }
        if (path.endsWith('/start')) { restarted = true; return { status: 202 }; }
        if (path === '/v1/agents/import') {
          commands.push('import');
          expect(restarted).toBe(true); expect(deleted).toEqual(['source']);
          expect(await opts!.raw!.slice(0, 12).text()).toBe('HATCHABOT/2\n');
          return { status: 202, json: { operation: { id: 'operation' } } };
        }
        expect(path).toBe('/v1/operations/operation');
        if (++polls === 1) {
          if (mode === 'transient read') throw new Error('connection lost');
          if (mode === 'unpublished') elapsed += 20 * 60_000; // The read uses the remaining time.
          if (mode === 'cancel import' || mode === 'still running') queueMicrotask(() => signals.emit('SIGTERM'));
          return { status: 200, json: { id: 'operation', status: mode === 'resumed' ? 'interrupted' : 'running' } };
        }
        expect(existsSync(join(work, 'large.hatchabot'))).toBe(true);
        expect(deleted).toEqual(['source']);
        if (stalls) return { status: 200, json: { id: 'operation', status: 'running', agentId: mode === 'still running' ? 'imported' : undefined } };
        return { status: 200, json: { id: 'operation', agentId: 'imported', status: mode === 'partial import' ? 'failed' : 'succeeded' } };
      },
      settle: (id: string) => ({ id }),
    };
    const result = withTransferCleanup(async (dir: string, _ids: Set<string>, signal: AbortSignal) => {
      work = dir;
      const checks = await largeRoundTrip(dir, 240, ops, signal);
      expect(checks.every(([, ok]: [string, boolean]) => ok)).toBe(['success', 'transient read', 'resumed'].includes(mode));
    }, { folder: home, signals, request: ops.api, pause: ops.sleep });
    if (['success', 'corrupt', 'transient read', 'resumed'].includes(mode)) await result;
    else if (stalls) await expect(result).rejects.toThrow(/timed out.*transfer operation operation/i);
    else await expect(result).rejects.toThrow();
    if (mode.startsWith('low')) { expect(commands).toEqual([]); expect(deleted).toEqual([]); }
    else if (['partial create', 'cancel download', 'legacy', 'wrong length', 'disk changed'].includes(mode)) {
      expect(deleted).toEqual(['source']); expect(commands).not.toContain('import');
      if (mode === 'disk changed') expect(commands).not.toContain('download');
    } else { expect(deleted).toEqual(mode === 'unpublished' ? ['source'] : ['source', 'imported']); expect(polls).toBe(2); }
    expect(report.mock.calls.some(args => args.includes(
      'Large transfer verified (HATCHABOT/2, source restart, imported SHA-256): ' + 'a'.repeat(64),
    ))).toBe(['success', 'transient read', 'resumed'].includes(mode));
    expect(existsSync(work)).toBe(false);
    expect(signals.listenerCount('SIGINT') + signals.listenerCount('SIGTERM')).toBe(0);
  } finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); }
});

it('measures the mounted Docker volume and layer, the serving database’s copy stage and the download folder', async () => {
  const home = mkdtempSync(join(tmpdir(), 'hb-disk-facts-'));
  vi.stubEnv('HOME', home); vi.stubEnv('HATCHABOT_URL', 'http://localhost:8080');
  const db = '/fixture/data/registry.sqlite', fsRoot = '/proc/9876/root';
  const mount = { Name: 'fixture-vol', Destination: '/home/node', Type: 'volume', Driver: 'local' };
  let constrained = '';
  const measured: string[] = [], execs: string[] = [], probes: string[] = [], removed: string[] = [], listed: string[] = [];
  const space = (name: string) => { measured.push(name); return name === constrained ? 2 ** 30 + 240 * 2 ** 20 : 10 * 2 ** 30; };
  vi.resetModules();
  vi.doMock('node:fs', async importOriginal => ({
    ...await importOriginal<typeof import('node:fs')>(),
    readlinkSync: (path: string) => { expect(path).toBe('/proc/9876/cwd'); return '/fixture'; },
    readdirSync: (path: string) => { expect(path).toBe('/proc/9876/fd'); return ['4']; },
    statSync: (path: string) => { expect([fsRoot + db, '/proc/9876/fd/4']).toContain(path); return { dev: 1, ino: 12 }; },
    statfsSync: (path: string) => {
      expect(path === home || new RegExp('^' + fsRoot + '/fixture/data/move-copies-[0-9a-f]{16}$').test(path)).toBe(true);
      return { bsize: 4096n, bavail: BigInt(space(path === home ? 'download' : 'stage') / 4096) };
    },
  }));
  vi.doMock('node:child_process', async importOriginal => ({
    ...await importOriginal<typeof import('node:child_process')>(),
    execFileSync: (bin: string, args: string[]) => {
      if (bin === 'ss') return 'LISTEN 0 128 127.0.0.1:8080 users:(("node",pid=9876,fd=8))';
      if (bin === 'systemctl') return '9876';
      expect(bin).toBe('docker');
      if (args.at(-1) === '{{.ID}}') return 'fixture-engine';
      if (args.at(-1) === '{{.DockerRootDir}}') return '/daemon/data';
      if (args[0] === 'inspect') return JSON.stringify([mount]);
      if (args[0] === 'volume' && args[1] === 'create') { probes.push(args[2]!); return args[2]!; }
      if (args[0] === 'volume' && args[1] === 'rm') { removed.push(args.at(-1)!); return ''; }
      if (args[0] === 'volume') return JSON.stringify([{Mountpoint:`/daemon/data/volumes/${args[2]}/_data`}]);
      const head = 'filesystem 1024-blocks used available capacity mounted';
      const line = (path: string) => 'fs 99999999 0 ' + space(path) / 1024 + ' 0% ' + path;
      if (args[0] === 'run') {
        // The probe: a throwaway volume on the install's image, no network, no capabilities.
        expect(args).toEqual(['run', '--rm', '--network', 'none', '--cap-drop', 'ALL', '--entrypoint', '/bin/df',
          '-v', probes.at(-1) + ':/home/node', 'fixture-image', '-Pk', '/home/node', '/']);
        return [head, line('/home/node'), line('/')].join('\n');
      }
      expect(args.slice(0, 4)).toEqual(['exec','sample','/bin/df','-Pk']);
      execs.push(args[1]!);
      return head + '\n' + line(args[4]!);
    },
  }));
  vi.doMock('../scripts/live-lib.mjs', () => ({
    BASE: 'http://localhost:8080',
    hbt: () => ({out: 'fixture diagnostic on stderr', stdout: JSON.stringify({facts:{dockerContext:{pinned:'fixture'}, db:{present:true,path:db}, runtimeImageName:'fixture-image', runtimeImage:{}}})}),
    api: (path: string) => { listed.push(path); return {status:200, json: [{id:'local',kind:'local'}]}; },
  }));
  try {
    // @ts-expect-error plain JS harness
    const { checkTransferSpace } = await import('../scripts/transfer-space.mjs');
    await checkTransferSpace(home, 240);
    expect(measured.sort()).toEqual(['/', '/home/node', 'download', 'stage']);
    for (constrained of ['/', '/home/node', 'stage', 'download']) await expect(checkTransferSpace(home, 240)).rejects.toThrow(/Insufficient free space/);
    // With no agent of its own yet, it lists no agent and enters none: the household's stay untouched.
    expect(listed).toEqual([]); expect(execs).toEqual([]);
    expect(probes).toHaveLength(5); expect(removed).toEqual(probes);
    // With this run's own agent, it measures inside that one only.
    constrained = ''; measured.length = 0;
    await checkTransferSpace(home, 240, 4, { id: 'own', hostId: 'local', state: 'RUNNING', runtimeRef: 'docker://sample' });
    expect(measured.sort()).toEqual(['/', '/home/node', 'download', 'stage']);
    expect(execs).toEqual(['sample', 'sample']); expect(listed).toEqual(['/v1/hosts']);
  } finally {
    vi.doUnmock('node:fs'); vi.doUnmock('node:child_process'); vi.doUnmock('../scripts/live-lib.mjs');
    vi.resetModules(); vi.unstubAllEnvs(); rmSync(home, {recursive:true, force:true});
  }
});
